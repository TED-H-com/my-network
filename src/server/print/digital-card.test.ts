import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseSync } from "vite";
import { expect, it } from "vitest";
import { signedInApp } from "../../../test/helpers/http.ts";
import { wangDaming } from "../../../test/helpers/people.ts";
import { createTestRuntime } from "../../../test/helpers/runtime.ts";
import { cardSvgQuerySchema } from "../../shared/api.ts";
import { AppError } from "../../shared/errors.ts";
import { exportLabelsFor } from "../domain/exports.ts";
import { savePerson } from "../domain/people.ts";
import { readSetting } from "../domain/settings.ts";
import { renderDigitalCard } from "./digital-card.ts";

it("keeps the entire static graph including re-exports browser-safe", () => {
	const visited = new Set<string>();
	function visit(path: string) {
		if (visited.has(path)) return;
		visited.add(path);
		const { program, errors } = parseSync(path, readFileSync(path, "utf8"));
		expect(errors, path).toEqual([]);
		for (const statement of program.body) {
			if (
				statement.type !== "ImportDeclaration" &&
				statement.type !== "ExportAllDeclaration" &&
				statement.type !== "ExportNamedDeclaration"
			)
				continue;
			const specifier = statement.source?.value;
			if (!specifier) continue;
			expect(specifier, path).not.toMatch(
				/^(?:node:|(?:sharp|pdf-lib|kysely|better-sqlite3|pg)(?:\/|$))/,
			);
			if (specifier.startsWith(".")) {
				const next = resolve(dirname(path), specifier);
				expect(next).not.toMatch(/\/server\/(domain|db)\//);
				visit(next);
			}
		}
	}
	visit(resolve(import.meta.dirname, "digital-card.ts"));
	expect(visited).toContain(resolve(import.meta.dirname, "../../shared/cardsvg.ts"));
});

it("matches the SVG served to a signed-in owner byte for byte", async () => {
	const runtime = await createTestRuntime();
	try {
		const { ctx } = runtime;
		const client = await signedInApp(runtime);
		const record = await savePerson(
			ctx,
			null,
			{ edit: wangDaming(), baseUpdatedAt: null },
			"owner",
		);
		const role = record.identities[0];
		if (!role) throw new AppError("internal", "Expected a role");
		const params = { template: "modern", accent: "#123abc", size: "91x55" };
		const { language } = await readSetting(ctx.db, "preferences");
		const result = renderDigitalCard(record, role.id, {
			...cardSvgQuerySchema.parse(params),
			...exportLabelsFor(language),
		});
		const response = await client.request(
			`/api/people/${record.id}/identities/${role.id}/card.svg?${new URLSearchParams(params)}`,
		);
		expect(response.status).toBe(200);
		expect(response.headers.get("x-card-qr")).toBe(result.qr);
		expect(await response.text()).toBe(result.svg);
	} finally {
		await runtime.dispose();
	}
});

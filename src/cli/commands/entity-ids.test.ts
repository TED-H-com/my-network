import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { cliStorage, runCli } from "../../../test/helpers/cli.ts";
import { malformed, snapshot, stoppedLink } from "../../../test/helpers/entity-ids.ts";
import { person, wangDaming } from "../../../test/helpers/people.ts";
import { createTestRuntime } from "../../../test/helpers/runtime.ts";
import { createApiToken } from "../../server/auth/tokens.ts";
import { savePerson } from "../../server/domain/people.ts";
import { parseJsonExport } from "../../server/export/json.ts";
import { exportCommand } from "./export.ts";
import { googleCommands } from "./google.ts";
import { tokenCommands } from "./token.ts";

async function installation() {
	const runtime = await createTestRuntime();
	onTestFinished(() => runtime.dispose());
	const { ctx, dataDir } = runtime;
	const keeper = await savePerson(ctx, null, { edit: wangDaming(), baseUpdatedAt: null }, "owner");
	await stoppedLink(ctx, keeper.id);
	return { ctx, dataDir, keeper, env: cliStorage(dataDir) };
}

it("refuses malformed Google person IDs without resuming the link", async () => {
	const { ctx, keeper, dataDir, env } = await installation();
	const before = await snapshot(ctx.db);
	for (const id of malformed(keeper.id)) {
		await runCli(googleCommands, dataDir, ["google", "send-again", id], env, {
			code: "conflict",
			message: "The Google contact changed. Review it again.",
		});
		expect(await snapshot(ctx.db)).toEqual(before);
	}
});

it("keeps exact token names available without revoking an aliased ID", async () => {
	const { ctx, dataDir, env } = await installation();
	const { view } = await createApiToken(ctx.db, ctx.now().toISOString(), {
		name: "team",
		scope: "read",
	});
	const before = await snapshot(ctx.db);
	for (const id of malformed(view.id)) {
		await runCli(tokenCommands, dataDir, ["token", "revoke", id], env, {
			code: "not_found",
			message: `API token ${id} not found`,
		});
		expect(await snapshot(ctx.db)).toEqual(before);
	}
	const { stdout } = await runCli(tokenCommands, dataDir, ["token", "revoke", view.name], env);
	expect(stdout.join(" ")).toContain(`Revoked team (${view.id})`);
});

it("skips malformed export selections and matches no contacts for invalid filters", async () => {
	const { ctx, keeper, dataDir, env } = await installation();
	const other = await savePerson(
		ctx,
		null,
		{ edit: person({ latin: "Lee" }), baseUpdatedAt: null },
		"owner",
	);
	const org = keeper.identities[0]?.organization;
	const tag = keeper.tags[0];
	expect.assert(org && tag);
	const before = await snapshot(ctx.db);
	const file = join(dataDir, "export.json");
	const read = async (key: string, value: string) => {
		await runCli(
			exportCommand,
			dataDir,
			["export", "json", "--out", file, "--force", key, value],
			env,
		);
		expect(await snapshot(ctx.db)).toEqual(before);
		return parseJsonExport(await readFile(file, "utf8")).people.map((p) => p.id);
	};
	for (const [option, id] of [
		["--ids", keeper.id],
		["--organization", org.id],
		["--tag-ids", tag.id],
	] as const) {
		for (const value of malformed(id)) expect(await read(option, value)).toEqual([]);
	}
	for (const id of malformed(keeper.id))
		expect(await read("--ids", `${other.id},${id}`)).toEqual([other.id]);
});

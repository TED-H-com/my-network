import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, expect, it } from "vitest";
import { TEST_PASSPHRASE } from "../../../test/helpers/http.ts";
import {
	migrationHistory,
	releasedInstallation,
} from "../../../test/helpers/released-installation.ts";
import { TEST_DIALECT, TEST_PG_URL, testSchema } from "../../../test/helpers/runtime.ts";
import { dropSchemas } from "../../../test/helpers/supabase.ts";
import { MOCK_API_KEY } from "../../../tools/mock-upstream/server.ts";
import { useMockUpstream as mockUpstream } from "../../../tools/mock-upstream/testkit.ts";
import { personListSchema } from "../../shared/api.ts";
import { matchKey, organizationKey } from "../../shared/bilingual.ts";
import { emptyExtraction } from "../../shared/extraction.ts";
import { checkPassphrase } from "../auth/setup.ts";
import type { TableName } from "../backup/tables.ts";
import { tablePages } from "../backup/write.ts";
import { FsBlobStore } from "../blobs/store.ts";
import type { AppContext } from "../context.ts";
import { searchKeysCurrent } from "../domain/search-keys.ts";
import { readSetting, resolveLlmSettings } from "../domain/settings.ts";
import { toModelImage } from "../imaging/normalize.ts";
import { type RunningServer, startServer } from "../main.ts";
import { buildMigrations } from "./migrations.ts";

type Installation = Awaited<ReturnType<typeof releasedInstallation>>;
const mock = mockUpstream();

const readingText = "Harbor lantern workshop";

// Keep printed values, stored JSON and binary embeddings verbatim. Account for
// derived keys, new defaults, the token touch and the four unfinished readings.
function expectedRow(old: Installation, table: TableName, original: Record<string, unknown>) {
	const row = { ...original };
	delete row.search_text;
	if (table === "person" || table === "organization") {
		const fold = table === "person" ? matchKey : organizationKey;
		row.name_key_local = fold(String(row.name_local));
		row.name_key_latin = fold(String(row.name_latin));
	}
	if (table === "tag") row.name_key = matchKey(String(row.name));
	if (table === "contact_point" && (row.kind === "address" || row.kind === "other"))
		row.normalized = matchKey(String(row.value || row.value_latin));
	if (table === "api_token" && row.id === old.auth.tokenId) row.last_used_at = expect.any(String);
	if (table === "card") {
		Object.assign(row, {
			import_draft_json: null,
			import_destination_json: null,
			replace_draft_hash: null,
		});
		const capture = old.captures.find((c) => c.cardId === row.id);
		if (capture?.state === "confirmed") {
			Object.assign(row, { extraction_status: "skipped", extraction_error: "" });
		} else if (capture && capture.state !== "failed") {
			Object.assign(row, {
				extraction_status: "done",
				extraction_error: "",
				extraction_provider: old.settings.ai.provider,
				extraction_model: old.settings.ai.model,
				draft_source: "ai",
				extraction_json: expect.stringContaining(readingText),
				draft_json: expect.stringContaining(readingText),
				updated_at: expect.any(String),
			});
		}
	}
	if (table === "person")
		Object.assign(row, {
			family_local: "",
			given_local: "",
			family_latin: "",
			given_latin: "",
			client_key: null,
			client_key_hash: null,
		});
	if (table === "person_tag" || table === "face_rejection") row.copied_by_merge = null;
	return row;
}

async function checkRecords(ctx: AppContext, old: Installation) {
	expect(await searchKeysCurrent(ctx.db)).toBe(true);
	await ctx.withSnapshot(async (tx) => {
		for (const table of old.tables) {
			const rows = [];
			for await (const page of tablePages(tx, table)) rows.push(...page);
			const before = old.before.get(table.name);
			assert.isDefined(before);
			const expected = before.map((row) => expectedRow(old, table.name, row));
			const actual =
				table.name === "setting" ? rows.filter((r) => r.key !== "searchKeyVersion") : rows;
			expect(actual, table.name).toMatchObject(expected);
		}
	});
	expect(old.pictures.size).toBe(93);
	const keys = new Set<string>();
	for await (const key of ctx.blobs.list()) keys.add(key);
	expect(keys).toEqual(new Set(old.pictures.keys()));
	for (const [key, bytes] of old.pictures)
		expect((await ctx.blobs.get(key)).equals(bytes), key).toBe(true);
}

async function checkHttp(server: RunningServer, old: Installation) {
	const session = { Cookie: old.auth.cookie };
	const token = { Authorization: `Bearer ${old.auth.token}` };
	async function request(path: string, init: RequestInit = {}) {
		const response = await fetch(server.localUrl + path, { headers: session, ...init });
		expect(response.status, path).toBe(200);
		return response.json();
	}
	expect(server.setupCode).toBeNull();
	expect(await checkPassphrase(server.runtime.ctx.db, TEST_PASSPHRASE)).toBe(true);
	for (const [via, headers] of Object.entries({ session, token })) {
		expect(await request("/api/session", { headers })).toMatchObject({
			authenticated: true,
			setupRequired: false,
			via,
			scope: "write",
		});
	}
	expect(await request("/api/cards?status=draft&q=陶禾潞")).toMatchObject({
		items: [{ id: "01a2b537-26af-7370-be11-f3108a796dc1", name: { latin: "Lu Tao" } }],
	});
	const people = personListSchema.parse(await request("/api/people?sort=name"));
	expect(people.total).toBe(10);
	expect(people.groups?.reduce((total, group) => total + group.count, 0)).toBe(10);
	expect(people.items.find((p) => p.name.local === "沐知嶼")?.group).toEqual({
		kind: "letter",
		letter: "M",
	});
	expect(people.items.find((p) => p.name.local === "柳星舷")?.group).toEqual({
		kind: "strokes",
		count: 9,
	});
	for (const { clientKey, cardId, front } of old.captures) {
		const bytes = old.pictures.get(front.original_sha);
		assert.isDefined(bytes);
		const body = new FormData();
		body.set("front", new Blob([new Uint8Array(bytes)], { type: "image/jpeg" }), "front.jpg");
		body.set("clientKey", clientKey);
		// An existing capture returns its card (200), never a new upload (201).
		expect(await request("/api/cards", { method: "POST", headers: token, body })).toMatchObject({
			id: cardId,
		});
	}
}

async function checkWork(ctx: AppContext, old: Installation) {
	const jobs = await ctx.db.selectFrom("job").selectAll().orderBy("id").execute();
	expect(jobs).toHaveLength(old.captures.length);
	const sizes = [];
	for (const { job, state, front } of old.captures) {
		const actual = jobs.find((row) => row.id === job.id);
		assert.isDefined(actual);
		if (state === "failed") {
			expect(actual).toEqual({ ...job, after_job_id: null });
			continue;
		}
		expect(actual).toMatchObject({
			...job,
			after_job_id: null,
			status: "done",
			attempts: job.attempts + 1,
			locked_by: null,
			locked_until: null,
			last_error: "",
			result_json: expect.any(String),
			finished_at: expect.any(String),
			updated_at: expect.any(String),
		});
		const result = JSON.parse(actual.result_json ?? "null");
		if (state === "confirmed") {
			expect(result).toEqual({ skipped: "not_a_draft" });
			continue;
		}
		expect(result).toMatchObject({ draft: "draft_replaced", model: old.settings.ai.model });
		const cropped = old.pictures.get(front.cropped_sha ?? "");
		assert.isDefined(cropped);
		sizes.push((await toModelImage(cropped)).bytes.length);
	}
	// Count cumulative calls across both starts, distinguishing the individual fronts.
	const requests = mock().control.requests;
	expect(requests).toHaveLength(3);
	expect(new Set(sizes).size).toBe(3);
	expect(requests.flatMap((r) => r.imageBytes).sort()).toEqual(sizes.sort());
	for (const call of requests)
		expect(call).toMatchObject({
			provider: old.settings.ai.provider,
			model: old.settings.ai.model,
			schemaName: "business_card",
			imageCount: 1,
			authValid: true,
			responseStatus: 200,
		});
	return jobs;
}

it("starts a populated v0.1.0 installation twice and resumes each outstanding reading once", async () => {
	const dataDir = await mkdtemp(join(tmpdir(), "mn-upgrade-"));
	try {
		const old = await releasedInstallation(dataDir, mock().url);
		for (let i = 0; i < 3; i++)
			mock().control.enqueue({ value: { ...emptyExtraction(), otherText: [readingText] } });
		const migrations = Object.keys(buildMigrations(TEST_DIALECT)).sort();
		expect(migrations.slice(0, 15).map((name) => name.slice(0, 4))).toEqual(
			Array.from({ length: 15 }, (_, i) => String(i + 1).padStart(4, "0")),
		);
		async function boot() {
			// Keep the production database opener on both engines. Postgres uses
			// local files for the pictures, as it does in the rest of the suite.
			const server = await startServer(old.config, {
				faces: null,
				...(TEST_PG_URL && { blobs: new FsBlobStore(join(dataDir, "blobs")) }),
			});
			try {
				const { ctx } = server.runtime;
				expect(ctx.dialect).toBe(TEST_DIALECT);
				const history = await migrationHistory(ctx.db);
				expect(history.map((row) => row.name)).toEqual(migrations);
				expect(history[0]).toEqual(old.history[0]);
				await server.work.idle();
				expect(await readSetting(ctx.db, "preferences")).toEqual({
					...old.settings.preferences,
					showLocalNumbers: false,
				});
				expect(await readSetting(ctx.db, "face")).toEqual(old.settings.face);
				expect(await resolveLlmSettings(ctx)).toEqual({
					provider: "openai-compatible",
					model: "mock-gpt-small",
					baseUrl: mock().url,
					apiKey: MOCK_API_KEY,
				});
				expect(
					await ctx.db.selectFrom("capture_key").selectAll().orderBy("client_key").execute(),
				).toEqual(
					old.captures
						.map((c) => ({ client_key: c.clientKey, created_at: old.at }))
						.sort((a, b) => a.client_key.localeCompare(b.client_key)),
				);
				await checkHttp(server, old);
				await server.work.idle();
				const jobs = await checkWork(ctx, old);
				await checkRecords(ctx, old);
				const cards = await ctx.db.selectFrom("card").selectAll().orderBy("id").execute();
				return { history, jobs, cards };
			} finally {
				await server.close();
			}
		}
		const first = await boot();
		expect(await boot()).toEqual(first);
	} finally {
		if (TEST_PG_URL) await dropSchemas(TEST_PG_URL, [testSchema(dataDir)]);
		await rm(dataDir, { recursive: true, force: true });
	}
});

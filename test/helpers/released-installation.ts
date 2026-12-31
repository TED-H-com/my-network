import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { InsertObject } from "kysely";
import { assert, expect } from "vitest";
import { setPassphrase } from "../../src/server/auth/setup.ts";
import { openVerifiedBackup, readBlob, tableRows } from "../../src/server/backup/read.ts";
import { historicalTables } from "../../src/server/backup/schema.ts";
import type { TableName } from "../../src/server/backup/tables.ts";
import { tablePages } from "../../src/server/backup/write.ts";
import { type AppConfig, loadConfig } from "../../src/server/config.ts";
import { openDatabase } from "../../src/server/db/connect.ts";
import type { Database, Db, JobTable, Tx } from "../../src/server/db/schema.ts";
import { newId } from "../../src/shared/ids.ts";
import { MOCK_API_KEY } from "../../tools/mock-upstream/server.ts";
import { TEST_COST, TEST_PASSPHRASE } from "./http.ts";
import { TEST_PG_URL, testSchema } from "./runtime.ts";

export function migrationHistory(db: Db) {
	return db
		.withTables<{ kysely_migration: { name: string; timestamp: string } }>()
		.selectFrom("kysely_migration")
		.selectAll()
		.orderBy("name")
		.execute();
}

// Freeze the release's on-disk format independently of the current settings and secret writers.
async function releasedSettings(dataDir: string, baseUrl: string) {
	const key = randomBytes(32);
	await writeFile(join(dataDir, "master.key"), `${key.toString("base64")}\n`, { mode: 0o600 });
	const iv = randomBytes(12);
	const cipher = createCipheriv("aes-256-gcm", key, iv);
	const encrypted = Buffer.concat([cipher.update(MOCK_API_KEY), cipher.final()]);
	const parts = [iv, encrypted, cipher.getAuthTag()].map((part) => part.toString("base64url"));
	return {
		preferences: { defaultRegion: "JP", language: "en" },
		face: { suggestThreshold: 0.4, strongThreshold: 0.6 },
		ai: {
			provider: "openai-compatible",
			model: "mock-gpt-small",
			baseUrl,
			apiKeyEncrypted: `v1.${parts.join(".")}`,
		},
	};
}

async function owner(tx: Tx, at: string) {
	await setPassphrase(tx, at, TEST_PASSPHRASE, TEST_COST);
	const hash = (token: string) => createHash("sha256").update(token).digest("hex");
	const session = randomBytes(32).toString("base64url");
	await tx
		.insertInto("session")
		.values({
			id_hash: hash(session),
			created_at: at,
			last_seen_at: at,
			expires_at: new Date(Date.parse(at) + 30 * 86_400_000).toISOString(),
			user_agent: "release-browser",
		})
		.execute();
	const prefix = `mn_${randomBytes(4).toString("hex")}`;
	const token = `${prefix}_${randomBytes(32).toString("base64url")}`;
	const tokenId = newId();
	await tx
		.insertInto("api_token")
		.values({
			id: tokenId,
			name: "Release writer",
			token_hash: hash(token),
			token_prefix: prefix,
			scope: "write",
			created_at: at,
			last_used_at: null,
			revoked_at: null,
		})
		.execute();
	return { cookie: `mn_session=${session}`, token, tokenId };
}

// The ZIP has only finished readings and no client keys. Reuse prepared fronts for
// separate captures so every original card (including its stored JSON) stays intact.
async function readings(tx: Tx, at: string) {
	const cases = ["waiting", "running", "retry", "failed", "confirmed"] as const;
	const fronts = await tx
		.selectFrom("card_image")
		.selectAll()
		.where("side", "=", "front")
		.orderBy("id")
		.limit(cases.length)
		.execute();
	const captures = [];
	for (const [index, state] of cases.entries()) {
		const front = fronts[index];
		assert.isDefined(front);
		const source = await tx
			.selectFrom("card")
			.selectAll()
			.where("id", "=", front.card_id)
			.executeTakeFirstOrThrow();
		const cardId = newId();
		const clientKey = newId();
		const rev = state === "running" ? 1 : 0;
		const confirmed = state === "confirmed";
		const failed = state === "failed";
		const running = state === "running";
		const retry = state === "retry";
		const error = failed ? "Invalid provider key" : retry || confirmed ? "Service unavailable" : "";
		const started = state !== "waiting";
		await tx
			.insertInto("card")
			.values({
				...source,
				id: cardId,
				client_key: clientKey,
				image_rev: rev,
				person_id: confirmed ? source.person_id : null,
				status: confirmed ? "confirmed" : "draft",
				confirmed_at: confirmed ? at : null,
				created_at: at,
				updated_at: at,
				extraction_status: failed ? "failed" : started ? "running" : "pending",
				extraction_provider: started ? "openai-compatible" : "",
				extraction_model: started ? "mock-gpt-small" : "",
				extraction_error: failed
					? `upstream_failed/auth: ${error}`
					: error
						? `upstream_failed: ${error}`
						: "",
				extraction_json: null,
				draft_json: confirmed ? source.draft_json : null,
				draft_source: confirmed ? "owner" : "none",
			})
			.execute();
		await tx
			.insertInto("card_image")
			.values({ ...front, id: newId(), card_id: cardId, created_at: at, updated_at: at })
			.execute();
		// failJob in v0.1.0 queues a transient failure after 5s. A non-retryable
		// failure stays failed even though it has not spent all four attempts.
		const after = (ms: number) => new Date(Date.parse(at) + ms).toISOString();
		const job = {
			id: newId(),
			kind: "card.read",
			payload_json: JSON.stringify({ cardId, rev }),
			dedupe_key: `card.read:${cardId}:${rev}`,
			status: running ? "running" : failed ? "failed" : "queued",
			attempts: started ? 1 : 0,
			max_attempts: 4,
			run_after: retry || confirmed ? after(5000) : at,
			locked_by: running ? "release:42:abcd1234" : null,
			locked_until: running ? after(60000) : null,
			last_error: error,
			result_json: null,
			created_at: at,
			updated_at: at,
			finished_at: failed ? at : null,
		} satisfies Omit<JobTable, "after_job_id">;
		await tx
			.insertInto("job")
			.values(job as JobTable)
			.execute();
		captures.push({ state, cardId, clientKey, front, job });
	}
	return captures;
}

export async function releasedInstallation(dataDir: string, baseUrl: string) {
	const config: AppConfig = loadConfig(
		TEST_PG_URL === null
			? {}
			: {
					MYNETWORK_BACKEND: "supabase",
					MYNETWORK_SUPABASE_DB_URL: TEST_PG_URL,
					MYNETWORK_SUPABASE_SCHEMA: testSchema(dataDir),
					MYNETWORK_SUPABASE_URL: baseUrl,
					MYNETWORK_SUPABASE_SERVICE_KEY: MOCK_API_KEY,
				},
		{ dataDir, port: 0, faceModels: "manual", logLevel: "silent" },
	);
	const settings = await releasedSettings(dataDir, baseUrl);
	const database = await openDatabase(config, { migrate: false });
	try {
		const archive = await openVerifiedBackup(
			"test/fixtures/backups/v0.1.0.zip",
			undefined,
			database.dialect,
		);
		try {
			expect(archive.manifest.schemaVersion).toBe("0001_initial");
			// historicalTables migrates only to the manifest version. Never run restore,
			// which would upgrade in staging and reconcile installation-specific data.
			const tables = await historicalTables(database, archive.manifest);
			expect(tables).toHaveLength(19);
			const history = await migrationHistory(database.db);
			expect(history.map((row) => row.name)).toEqual(["0001_initial"]);
			const pictures = new Map<string, Buffer>();
			for (const [key, entry] of archive.blobs) {
				const bytes = Buffer.alloc(entry.size);
				await readBlob(archive, key, entry, bytes);
				const dir = join(dataDir, "blobs", key.slice(0, 2), key.slice(2, 4));
				await mkdir(dir, { recursive: true });
				await writeFile(join(dir, key), bytes, { mode: 0o600 });
				pictures.set(key, bytes);
			}
			const at = new Date(Date.now() - 120_000).toISOString();
			const data = await database.db.transaction().execute(async (tx) => {
				for (const table of tables) {
					const rows = [];
					for await (const row of tableRows(archive, table)) rows.push(row);
					await tx
						.insertInto(table.name)
						.values(rows as InsertObject<Database, TableName>[])
						.execute();
				}
				await tx
					.insertInto("setting")
					.values(
						Object.entries(settings).map(([key, value]) => ({
							key,
							value_json: JSON.stringify(value),
							updated_at: at,
						})),
					)
					.execute();
				const auth = await owner(tx, at);
				const captures = await readings(tx, at);
				const before = new Map<TableName, Record<string, unknown>[]>();
				for (const table of tables) {
					const rows = [];
					for await (const page of tablePages(tx, table)) rows.push(...page);
					before.set(table.name, rows);
				}
				return { auth, captures, before };
			});
			return { ...data, config, history, tables, pictures, settings, at };
		} finally {
			archive.zip.close();
		}
	} finally {
		await database.close();
	}
}

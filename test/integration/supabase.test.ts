import { randomBytes } from "node:crypto";
import { createWriteStream, existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApiToken } from "../../src/server/auth/tokens.ts";
import {
	BACKUP_TABLES,
	restoreBackup,
	verifyBackup,
	writeBackup,
} from "../../src/server/backup/index.ts";
import { type BlobStore, sha256Hex } from "../../src/server/blobs/store.ts";
import { type AppRuntime, createRuntime } from "../../src/server/bootstrap.ts";
import { type AppConfig, loadConfig } from "../../src/server/config.ts";
import type { AppContext } from "../../src/server/context.ts";
import { buildMigrations } from "../../src/server/db/migrations.ts";
import type { Db } from "../../src/server/db/schema.ts";
import { createCard, getCardDetail } from "../../src/server/domain/cards.ts";
import { confirmCard } from "../../src/server/domain/confirm.ts";
import { sweepUnreferencedBlobs } from "../../src/server/domain/lifecycle.ts";
import { listPeople, savePerson } from "../../src/server/domain/people.ts";
import { createCardWork } from "../../src/server/domain/pipeline.ts";
import { writeSetting } from "../../src/server/domain/settings.ts";
import { type RunningServer, startServer } from "../../src/server/main.ts";
import {
	cardListSchema,
	cardSummarySchema,
	peopleQuerySchema,
	sessionStateSchema,
} from "../../src/shared/api.ts";
import { localDate, newId } from "../../src/shared/ids.ts";
import { relationship, wangFirstCard } from "../helpers/drafts.ts";
import { photoBytes } from "../helpers/faces.ts";
import { cookieFrom } from "../helpers/http.ts";
import { renderTestCard } from "../helpers/images.ts";
import { person } from "../helpers/people.ts";
import {
	dropSchemas,
	objectPaths,
	queryPostgres,
	removeBuckets,
	supabaseAdmin,
	TEST_SUPABASE,
} from "../helpers/supabase.ts";

/**
 * The Supabase backend with nothing standing in for anything: a real project (see
 * `test/helpers/supabase.ts` for the three variables that name it), its Postgres, its Storage and
 * its Auth, and the server as it starts. Skipped without one.
 */
const project =
	TEST_SUPABASE === null || TEST_SUPABASE.dbUrl === null
		? null
		: { ...TEST_SUPABASE, dbUrl: TEST_SUPABASE.dbUrl };

type Backend = "local" | "supabase";

function cardForm(front: Buffer, back: Buffer): FormData {
	const form = new FormData();
	form.append("front", new Blob([new Uint8Array(front)], { type: "image/jpeg" }), "front.jpg");
	form.append("back", new Blob([new Uint8Array(back)], { type: "image/jpeg" }), "back.jpg");
	return form;
}

async function keysOf(store: BlobStore): Promise<string[]> {
	const keys: string[] = [];
	for await (const key of store.list()) keys.push(key);
	return keys;
}

/** Every row of a table, in the order its own database gives the primary key. */
async function rowsOf(
	db: Db,
	table: (typeof BACKUP_TABLES)[number],
): Promise<Record<string, unknown>[]> {
	let query = db.selectFrom(table.name).selectAll();
	for (const key of table.primaryKey) query = query.orderBy(db.dynamic.ref(key));
	return query.execute();
}

/**
 * Fills an installation the way using it does: a card captured with both sides and a photo, worked
 * on, and confirmed into a person with two roles; a second person; and a row in every table that
 * only a face engine, a code on a card or a doubt of the reader would have written. The values are
 * the awkward ones: two scripts, an emoji, quotes, line breaks, keys that a locale would sort
 * differently, a fraction that does not survive four bytes, and every value a byte can have.
 */
async function fill(ctx: AppContext): Promise<{ cardId: string }> {
	const card = await createCard(ctx, {
		clientKey: "capture-台北-🎪-0001",
		front: await renderTestCard(),
		back: await renderTestCard({ format: "png", lines: ["Office", "台北市信義區"] }),
		portrait: await photoBytes(),
		relationship: relationship({
			receivedDate: "2026-12-01",
			occasion: "台北國際電腦展 🎪",
			note: 'First line\nsecond "line" with a \\ and a\ttab',
		}),
	});
	const work = createCardWork(ctx);
	try {
		await work.start();
		await work.idle();
	} finally {
		await work.stop();
	}
	const captured = await getCardDetail(ctx.db, card.id);
	const { personId } = await confirmCard(
		ctx,
		card.id,
		{
			draft: wangFirstCard(),
			personId: null,
			baseUpdatedAt: null,
			isSelf: false,
			relationship: captured.relationship,
			faceIds: [],
		},
		"owner",
	);
	const other = await savePerson(
		ctx,
		null,
		{
			edit: person({ latin: "Ada Example" }, { note: "  'Quoted', and kept with its spaces  " }),
			baseUpdatedAt: null,
		},
		"owner",
	);

	const at = ctx.now().toISOString();
	const photo = await ctx.db
		.selectFrom("person_photo")
		.select(["id", "thumb_sha"])
		.where("card_id", "=", card.id)
		.executeTakeFirstOrThrow();
	const front = await ctx.db
		.selectFrom("card_image")
		.select("id")
		.where("card_id", "=", card.id)
		.where("side", "=", "front")
		.executeTakeFirstOrThrow();
	const faceId = newId();
	await ctx.db
		.insertInto("face")
		.values({
			id: faceId,
			person_photo_id: photo.id,
			card_image_id: null,
			box_json: JSON.stringify({ x: 8.5, y: 8, width: 40, height: 40 }),
			landmarks_json: "[]",
			score: Math.fround(0.83),
			embedding: Buffer.from(Array.from({ length: 512 }, (_, index) => (index * 7) % 256)),
			model: "a-face-model",
			crop_sha: photo.thumb_sha,
			person_id: personId,
			assigned_at: at,
			created_at: at,
		})
		.execute();
	await ctx.db
		.insertInto("face_rejection")
		.values({ face_id: faceId, person_id: other.id, created_at: at })
		.execute();
	await ctx.db
		.insertInto("qr_payload")
		.values({
			id: newId(),
			card_image_id: front.id,
			format: "qr",
			text: "https://example.com/名片?id=王大明&x=1",
			kind: "url",
			created_at: at,
		})
		.execute();
	await ctx.db
		.insertInto("review_item")
		.values({
			id: newId(),
			kind: "field_uncertain",
			status: "open",
			card_id: card.id,
			person_id: personId,
			subject_key: "subject",
			payload_json: JSON.stringify({ field: "電話", read: "(02) 2345-6789" }),
			resolution_json: null,
			created_at: at,
			resolved_at: null,
		})
		.execute();
	await ctx.db
		.insertInto("card_research")
		.values({
			id: newId(),
			card_id: card.id,
			person_id: personId,
			version: 1,
			status: "done",
			reason: null,
			provider: "openai",
			model: "a-research-model",
			query_json: JSON.stringify({ name: "王大明", organization: "台北 🎪", titles: ["經理"] }),
			findings_json: JSON.stringify([
				{
					text: "Edits the journal 期刊.",
					sources: [{ title: "Journal", url: "https://example.org/journal?a=1&b=名片" }],
				},
			]),
			created_at: at,
			accepted_json: "[0]",
		})
		.execute();
	await ctx.db
		.insertInto("setting")
		.values(
			["b", "B", "_b", "a-b", "ab", "é", "名片", "😀"].map((key) => ({
				key: `test.${key}`,
				value_json: JSON.stringify({ key, at: 0.1 + 0.2 }),
				updated_at: at,
			})),
		)
		.execute();
	await writeSetting(ctx.db, at, "aiLimits", {
		monthlyCalls: 200,
		monthlyTokens: null,
		warningPercent: 85,
	});
	await ctx.db
		.insertInto("google_link")
		.values({
			person_id: personId,
			resource_name: "people/c1",
			etag: "rev1",
			baseline_json: JSON.stringify({ names: { mine: [], google: [], updateTime: at } }),
			deleted_in_google: 1,
			keep_after_merge: 0,
			last_synced_at: at,
			last_error: "",
		})
		.execute();
	await ctx.db
		.insertInto("ai_usage")
		.values({
			id: newId(),
			at,
			month: localDate(ctx.config.timeZone, new Date(at)).slice(0, 7),
			provider: "openai-compatible",
			model: "本機模型",
			purpose: "card_read",
			input_tokens: 100,
			output_tokens: 20,
			outcome: "ok",
			error_code: "",
		})
		.execute();
	await createApiToken(ctx.db, at, { name: "reader", scope: "read" });
	return { cardId: card.id };
}

describe.skipIf(project === null)("an installation on a Supabase project", () => {
	// Skipped as a whole without a project, so there is one inside every test.
	const supabase = project ?? { url: "", serviceKey: "", dbUrl: "" };
	let schemas: string[];
	let buckets: string[];
	let accounts: string[];
	let folders: string[];
	let closers: Array<() => Promise<void>>;

	beforeEach(() => {
		schemas = [];
		buckets = [];
		accounts = [];
		folders = [];
		closers = [];
	});
	afterEach(async () => {
		for (const close of closers.reverse()) await close();
		const { admin } = supabaseAdmin(supabase).auth;
		for (const id of accounts) await admin.deleteUser(id);
		await removeBuckets(supabase, buckets);
		await dropSchemas(supabase.dbUrl, schemas);
		for (const folder of folders) await rm(folder, { recursive: true, force: true });
	});

	/**
	 * The configuration of a fresh installation, read from the environment as the server reads it.
	 * On Supabase it gets a schema and a bucket nobody has used; neither exists yet.
	 */
	async function configure(
		backend: Backend,
		extra: Record<string, string> = {},
	): Promise<AppConfig> {
		const dataDir = await mkdtemp(join(tmpdir(), "mynetwork-supabase-"));
		folders.push(dataDir);
		const name = randomBytes(6).toString("hex");
		const env: Record<string, string> = {
			MYNETWORK_LOG_LEVEL: "silent",
			MYNETWORK_FACE_MODELS: "manual",
			...extra,
		};
		if (backend === "supabase") {
			schemas.push(`mn_test_${name}`);
			buckets.push(`mn-test-${name}`);
			Object.assign(env, {
				MYNETWORK_BACKEND: "supabase",
				MYNETWORK_SUPABASE_URL: supabase.url,
				MYNETWORK_SUPABASE_SERVICE_KEY: supabase.serviceKey,
				MYNETWORK_SUPABASE_DB_URL: supabase.dbUrl,
				MYNETWORK_SUPABASE_SCHEMA: `mn_test_${name}`,
				MYNETWORK_SUPABASE_BUCKET: `mn-test-${name}`,
			});
		}
		return loadConfig(env, { dataDir, port: 0, webDir: join(dataDir, "no-web-client") });
	}

	/** The server, started the way `my-network serve` starts it: from its configuration alone. */
	async function start(config: AppConfig): Promise<RunningServer> {
		const server = await startServer(config);
		closers.push(() => server.close());
		return server;
	}

	/** An installation without a server in front of it, opened from its configuration alone. */
	async function open(backend: Backend): Promise<AppRuntime> {
		const runtime = await createRuntime(await configure(backend));
		closers.push(() => runtime.close());
		return runtime;
	}

	/** An account in the project's Auth, made the way its dashboard makes one. */
	async function account(name: string): Promise<{ email: string; password: string }> {
		const email = `${name}-${randomBytes(6).toString("hex")}@example.com`;
		const password = randomBytes(18).toString("base64url");
		const { data, error } = await supabaseAdmin(supabase).auth.admin.createUser({
			email,
			password,
			email_confirm: true,
		});
		if (error !== null) throw new Error(`Cannot create the account ${email}: ${error.message}`);
		accounts.push(data.user.id);
		return { email, password };
	}

	function signIn(server: RunningServer, email: string, password: string): Promise<Response> {
		return fetch(`${server.localUrl}/api/login`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ email, passphrase: password }),
		});
	}

	it("signs the owner in through Supabase Auth, and keeps a captured card in Postgres and Storage across a restart", async () => {
		const owner = await account("owner");
		const colleague = await account("colleague");
		const config = await configure("supabase", { MYNETWORK_SUPABASE_OWNER_EMAIL: owner.email });
		const [schema = "", bucket = ""] = [schemas[0], buckets[0]];
		const server = await start(config);

		// No passphrase to choose and no setup code: who the owner is, Supabase knows.
		expect(server.setupCode).toBeNull();
		const health = await fetch(`${server.localUrl}/api/health`);
		expect(await health.json()).toMatchObject({ status: "ok", backend: "supabase" });
		const session = await fetch(`${server.localUrl}/api/session`);
		expect(sessionStateSchema.parse(await session.json())).toMatchObject({
			authenticated: false,
			setupRequired: false,
			loginMethod: "supabase",
		});
		expect((await fetch(`${server.localUrl}/api/cards`)).status).toBe(401);

		const refused = { error: { code: "unauthorized", details: { reason: "invalid_credentials" } } };
		const wrong = await signIn(server, owner.email, "not the password of the owner");
		expect(wrong.status).toBe(401);
		expect(await wrong.json()).toMatchObject(refused);
		expect(cookieFrom(wrong)).toBeNull();

		// Somebody else with an account in the same project, and the password that is theirs:
		// Supabase lets them in, this installation does not.
		const theirs = await fetch(`${supabase.url}/auth/v1/token?grant_type=password`, {
			method: "POST",
			headers: { apikey: supabase.serviceKey, "Content-Type": "application/json" },
			body: JSON.stringify(colleague),
		});
		expect(theirs.status).toBe(200);
		const stranger = await signIn(server, colleague.email, colleague.password);
		expect(stranger.status).toBe(401);
		expect(await stranger.json()).toMatchObject(refused);
		expect(cookieFrom(stranger)).toBeNull();
		// Nor does their password open the owner's address.
		expect((await signIn(server, owner.email, colleague.password)).status).toBe(401);

		const accepted = await signIn(server, owner.email, owner.password);
		expect(accepted.status).toBe(200);
		expect(sessionStateSchema.parse(await accepted.json())).toMatchObject({
			authenticated: true,
			via: "session",
		});
		const cookie = cookieFrom(accepted);
		if (cookie === null) throw new Error("signing in did not set a session cookie");
		// The session the check opened at Supabase is closed again; the app keeps its own.
		const left = await queryPostgres<{ open: number }>(
			supabase.dbUrl,
			`select count(*)::int as open from auth.sessions as s
				inner join auth.users as u on u.id = s.user_id where u.email = $1`,
			[owner.email],
		);
		expect(left).toEqual([{ open: 0 }]);

		const created = await fetch(`${server.localUrl}/api/cards`, {
			method: "POST",
			headers: { Cookie: cookie, Origin: server.localUrl },
			body: cardForm(
				await renderTestCard(),
				await renderTestCard({ lines: ["David Wang", "Example Technology Co., Ltd."] }),
			),
		});
		expect(created.status).toBe(201);
		const card = cardSummarySchema.parse(await created.json());
		expect(card.processStatus).toBe("queued");

		// The server works on the card by itself; no provider is configured, so nothing is read.
		await server.work.idle();
		const prepared = await fetch(`${server.localUrl}/api/cards/${card.id}`, {
			headers: { Cookie: cookie },
		});
		const worked = cardSummarySchema.parse(await prepared.json());
		expect(worked).toMatchObject({ processStatus: "ready", extractionStatus: "skipped" });
		expect(worked.images.map((image) => image.side)).toEqual(["front", "back"]);
		const pictures = worked.images.flatMap((image) => [
			image.originalSha,
			image.thumbSha ?? "no thumbnail",
			image.croppedSha ?? "not flattened",
		]);
		expect(new Set(pictures).size).toBe(6);

		// Every picture is an object of the bucket, which is private, and the server hands out
		// the bytes Storage has.
		const storage = supabaseAdmin(supabase).storage;
		expect((await storage.getBucket(bucket)).data).toMatchObject({ name: bucket, public: false });
		for (const sha of pictures) {
			const path = `${sha.slice(0, 2)}/${sha.slice(2, 4)}/${sha}`;
			const { data } = await storage.from(bucket).download(path);
			if (data === null) throw new Error(`${path} is not in the bucket`);
			const stored = Buffer.from(await data.arrayBuffer());
			expect(sha256Hex(stored)).toBe(sha);
			const served = await fetch(`${server.localUrl}/api/blobs/${sha}`, {
				headers: { Cookie: cookie },
			});
			expect(served.status).toBe(200);
			expect(served.headers.get("content-type")).toBe(data.type);
			expect(Buffer.from(await served.arrayBuffer()).equals(stored)).toBe(true);
			expect((await fetch(`${server.localUrl}/api/blobs/${sha}`)).status).toBe(401);
		}
		// The bucket holds what the records name and nothing else, and this machine holds neither.
		const known = await queryPostgres<{ sha256: string }>(
			supabase.dbUrl,
			`select sha256 from "${schema}".blob order by sha256`,
		);
		expect(known.length).toBeGreaterThanOrEqual(pictures.length);
		expect((await objectPaths(supabase, bucket)).map((path) => basename(path))).toEqual(
			known.map((row) => row.sha256),
		);
		expect(
			await queryPostgres(supabase.dbUrl, `select id, process_status from "${schema}".card`),
		).toEqual([{ id: card.id, process_status: "ready" }]);
		expect(existsSync(join(config.dataDir, "blobs"))).toBe(false);
		expect(existsSync(join(config.dataDir, "my-network.db"))).toBe(false);

		await server.close();
		const again = await start(config);
		expect(again.setupCode).toBeNull();
		await again.work.idle();
		// The browser is still signed in: its session is a row in Postgres too.
		const listed = await fetch(`${again.localUrl}/api/cards`, { headers: { Cookie: cookie } });
		expect(listed.status).toBe(200);
		expect(cardListSchema.parse(await listed.json()).items).toEqual([worked]);
		const flattened = worked.images[0]?.croppedSha ?? "";
		const picture = await fetch(`${again.localUrl}/api/blobs/${flattened}`, {
			headers: { Cookie: cookie },
		});
		expect(picture.status).toBe(200);
		expect(picture.headers.get("content-type")).toBe("image/jpeg");
		expect(sha256Hex(Buffer.from(await picture.arrayBuffer()))).toBe(flattened);
		expect((await signIn(again, owner.email, owner.password)).status).toBe(200);
	});

	it.each([
		{ from: "SQLite and files", to: "Postgres and Storage", source: "local", target: "supabase" },
		{ from: "Postgres and Storage", to: "SQLite and files", source: "supabase", target: "local" },
	] as const)(
		"moves an installation from $from to $to in a backup, every row and every byte",
		async (way) => {
			const source = await open(way.source);
			const target = await open(way.target);
			expect([source.database.dialect, source.ctx.blobs.kind]).toEqual(
				way.source === "local" ? ["sqlite", "filesystem"] : ["postgres", "supabase-storage"],
			);
			expect([target.database.dialect, target.ctx.blobs.kind]).toEqual(
				way.target === "local" ? ["sqlite", "filesystem"] : ["postgres", "supabase-storage"],
			);
			const { cardId } = await fill(source.ctx);

			const schemaVersion = Object.keys(buildMigrations(source.database.dialect)).sort().at(-1);
			if (schemaVersion === undefined) throw new Error("there are no migrations");
			const options = { appVersion: "1.2.3", createdAt: source.ctx.now(), schemaVersion };
			const path = join(source.ctx.config.dataDir, "backup.zip");
			const manifest = await writeBackup(source.ctx, createWriteStream(path), options);
			expect(manifest.missingBlobs).toEqual([]);
			expect(await verifyBackup(path)).toEqual(manifest);
			const report = await restoreBackup(target.ctx, path, options);
			expect(report.blobsSkipped).toBe(0);
			expect(report.blobsWritten).toBe(manifest.blobs.count);

			// A thumbnail that was replaced when its card was flattened is nobody's any more. It
			// waits for the sweep where it is and does not travel: a backup carries what the
			// records name.
			const named = new Set<string>();
			for (const table of BACKUP_TABLES) {
				if (table.name === "blob") continue;
				for (const row of await rowsOf(source.ctx.db, table)) {
					for (const value of Object.values(row)) {
						if (typeof value === "string" && /^[0-9a-f]{64}$/.test(value)) named.add(value);
					}
				}
			}

			// Row by row: the same values of the same types, in the order each database gives them.
			for (const table of BACKUP_TABLES) {
				const all = await rowsOf(source.ctx.db, table);
				const rows =
					table.name === "blob" ? all.filter((row) => named.has(String(row.sha256))) : all;
				expect(rows.length, table.name).toBeGreaterThan(0);
				expect(await rowsOf(target.ctx.db, table), table.name).toStrictEqual(rows);
				expect(report.rows[table.name], table.name).toBe(rows.length);
			}
			// What belongs to one running installation stayed where it was.
			for (const table of ["session", "job", "auth_secret"] as const) {
				expect(await target.ctx.db.selectFrom(table).selectAll().execute(), table).toEqual([]);
			}

			// Byte by byte: every picture a record of the source names, and no other.
			const stored = await keysOf(source.ctx.blobs);
			const keys = stored.filter((key) => named.has(key));
			expect(keys.length).toBe(manifest.blobs.count);
			expect(keys.length).toBeGreaterThanOrEqual(8);
			expect(await keysOf(target.ctx.blobs)).toEqual(keys);
			let bytes = 0;
			for (const key of keys) {
				const copy = await target.ctx.blobs.get(key);
				expect(copy.equals(await source.ctx.blobs.get(key)), key).toBe(true);
				expect(sha256Hex(copy), key).toBe(key);
				bytes += copy.length;
			}
			expect(bytes).toBe(manifest.blobs.bytes);

			// The copy answers as the original does,
			const everyone = peopleQuerySchema.parse({});
			const people = await listPeople(source.ctx, everyone);
			expect(people.items).toHaveLength(2);
			expect(await listPeople(target.ctx, everyone)).toEqual(people);
			expect(await getCardDetail(target.ctx.db, cardId)).toEqual(
				await getCardDetail(source.ctx.db, cardId),
			);
			// and a backup of the copy is the backup it came from, to the byte of every table.
			const copyPath = join(target.ctx.config.dataDir, "backup.zip");
			const copy = await writeBackup(target.ctx, createWriteStream(copyPath), options);
			expect(copy).toEqual(manifest);
			expect(await verifyBackup(copyPath)).toEqual(manifest);

			// Once the source has swept what nobody names, the two hold the same pictures.
			const swept = await sweepUnreferencedBlobs(source.ctx, { graceMs: -1000 });
			expect(swept.blobs).toBe(stored.length - keys.length);
			expect(await keysOf(source.ctx.blobs)).toEqual(keys);
		},
	);
});

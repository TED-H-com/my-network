import { afterEach, beforeEach, expect, it } from "vitest";
import { signedInApp, type TestClient } from "../../../../test/helpers/http.ts";
import { person } from "../../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../../test/helpers/runtime.ts";
import { importPreviewSchema, importReportSchema } from "../../../shared/api.ts";
import { bilingual } from "../../../shared/bilingual.ts";
import { createApiToken } from "../../auth/tokens.ts";
import { sha256Hex } from "../../blobs/store.ts";
import { IMPORT_CHUNK_SIZE } from "../../domain/import.ts";
import { getPerson, savePerson } from "../../domain/people.ts";

const preview = "/api/import/preview";
const apply = "/api/import/apply";
const csv = Buffer.from(
	"Name,Email,Address,Note\nAda West,ada@example.com,5 Main Street,Introduced\nMax,,4 Park Road,\nIgnore,,,",
);
let runtime: TestRuntime;
let client: TestClient;

beforeEach(async () => {
	runtime = await createTestRuntime();
	client = await signedInApp(runtime);
});
afterEach(async () => runtime.dispose());

function upload(bytes: Uint8Array, fields: Record<string, string> = {}) {
	const body = new FormData();
	body.set("file", new File([bytes], "book.csv"));
	for (const [name, value] of Object.entries(fields)) body.set(name, value);
	return { method: "POST", body };
}

async function bearer(scope: "write" | "read") {
	const { ctx } = runtime;
	const { token } = await createApiToken(ctx.db, ctx.now().toISOString(), {
		name: "contacts",
		scope,
	});
	return { Authorization: `Bearer ${token}` };
}

it("accepts a Big5 file and records the write token as actor", async () => {
	const bytes = Buffer.concat([
		Buffer.from("Name,Email\r\n"),
		Buffer.from("a4fda46aa9fa", "hex"),
		Buffer.from(",wang@example.com"),
	]);
	const headers = await bearer("write");
	const response = await client.anonymous(preview, {
		...upload(bytes, { encoding: "big5" }),
		headers,
	});
	expect(response.status).toBe(200);
	const result = importPreviewSchema.parse(await response.json());
	expect(result).toMatchObject({
		encoding: "big5",
		format: "generic-csv",
		fileSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
		contacts: [
			{
				position: 1,
				summary: { name: bilingual("王大明"), email: "wang@example.com" },
				counts: { roles: 0, contacts: 1, photo: false, note: false, tags: 0 },
			},
		],
	});
	const fields = {
		encoding: "big5",
		fileSha256: result.fileSha256,
		decisions: JSON.stringify([{ position: 1, action: "new" }]),
	};
	const saved = await client.anonymous(apply, { ...upload(bytes, fields), headers });
	expect(saved.status).toBe(200);
	const report = importReportSchema.parse(await saved.json());
	const id = report.created[0]?.personId ?? "";
	const { db } = runtime.ctx;
	expect((await getPerson(db, id)).name).toEqual(bilingual("王大明"));
	expect(
		await db
			.selectFrom("change_log")
			.select(["actor", "action"])
			.where("entity_id", "=", id)
			.execute(),
	).toEqual([{ actor: "token:contacts", action: "import" }]);
});

it("previews a stored match and applies new, skip and merge as the owner", async () => {
	const { ctx } = runtime;
	const existing = await savePerson(
		ctx,
		null,
		{
			edit: person({ latin: "Ada West" }, { note: "Met in London" }),
			baseUpdatedAt: null,
			clientKey: "original-contact",
		},
		"owner",
	);
	const response = await client.request(preview, upload(csv));
	const { fileSha256, contacts } = importPreviewSchema.parse(await response.json());
	expect(contacts[0]?.candidates).toEqual([
		{ personId: existing.id, displayName: "Ada West", headline: null, reasons: ["name"] },
	]);
	const decisions = JSON.stringify([
		{ position: 1, action: "merge", personId: existing.id },
		{ position: 2, action: "new" },
		{ position: 3, action: "skip" },
	]);
	const result = await client.request(apply, upload(csv, { fileSha256, decisions }));
	expect(result.status).toBe(200);
	expect(importReportSchema.parse(await result.json())).toMatchObject({
		created: [{ position: 2 }],
		merged: [{ position: 1, personId: existing.id }],
		skipped: [3],
		failed: [],
	});
	const keys = await ctx.db
		.selectFrom("person")
		.select(["id", "client_key", "client_key_hash"])
		.execute();
	expect(keys).toEqual(
		expect.arrayContaining([
			{ id: existing.id, client_key: "original-contact", client_key_hash: expect.any(String) },
			expect.objectContaining({ client_key: null, client_key_hash: null }),
		]),
	);
	const saved = await getPerson(ctx.db, existing.id);
	expect(saved.note).toMatch(/^Met in London\n— 匯入 \d{4}-\d{2}-\d{2} —\nIntroduced$/);
	expect(saved.contacts).toContainEqual(
		expect.objectContaining({ kind: "address", value: "", valueLatin: "5 Main Street" }),
	);
	expect(
		await ctx.db.selectFrom("change_log").select("actor").where("action", "=", "import").execute(),
	).toEqual([{ actor: "owner" }, { actor: "owner" }]);
});

it("refuses even a one-byte change before writing any person", async () => {
	const { fileSha256 } = importPreviewSchema.parse(
		await (await client.request(preview, upload(csv))).json(),
	);
	const response = await client.request(
		apply,
		upload(Buffer.concat([csv, Buffer.from("\n")]), {
			fileSha256,
			decisions: JSON.stringify([{ position: 1, action: "new" }]),
		}),
	);
	expect(response.status).toBe(409);
	expect(await runtime.ctx.db.selectFrom("person").selectAll().execute()).toEqual([]);
});

it("requires a file and validates the encoding, digest and decision list", async () => {
	expect((await client.request(preview, { method: "POST", body: "text" })).status).toBe(415);
	expect((await client.request(preview, { method: "POST", body: new FormData() })).status).toBe(
		400,
	);
	expect((await client.request(preview, upload(Buffer.alloc(0)))).status).toBe(400);
	expect((await client.request(preview, upload(csv, { encoding: "latin1" }))).status).toBe(400);
	expect(
		(await client.request(apply, upload(csv, { fileSha256: "bad", decisions: "[]" }))).status,
	).toBe(400);
	const fileSha256 = sha256Hex(csv);
	expect((await client.request(apply, upload(csv, { fileSha256 }))).status).toBe(400);
	for (const decisions of [
		"[",
		"{}",
		'[{"position":1,"action":"merge"}]',
		'[{"position":0,"action":"new"}]',
		'[{"position":1,"action":"new"},{"position":1,"action":"skip"}]',
	]) {
		expect((await client.request(apply, upload(csv, { fileSha256, decisions }))).status).toBe(400);
	}
	expect(await runtime.ctx.db.selectFrom("person").selectAll().execute()).toEqual([]);
});

it("requires write scope and enforces the normal upload limit on both steps", async () => {
	const headers = await bearer("read");
	runtime.config.maxUploadBytes = 30;
	const small = await signedInApp(runtime);
	for (const path of [preview, apply]) {
		expect((await client.anonymous(path, { ...upload(csv), headers })).status).toBe(403);
		expect((await small.request(path, upload(csv))).status).toBe(413);
	}
});

it("binds decisions to the effective preview encoding, including automatic detection", async () => {
	const bytes = Buffer.from("Name,Email\n王大明,wang@example.com");
	const { fileSha256 } = importPreviewSchema.parse(
		await (await client.request(preview, upload(bytes))).json(),
	);
	const fields = { fileSha256, decisions: JSON.stringify([{ position: 1, action: "new" }]) };
	for (const encoding of ["big5", "utf-16le"]) {
		expect((await client.request(apply, upload(bytes, { ...fields, encoding }))).status).toBe(409);
	}
	expect(await runtime.ctx.db.selectFrom("person").selectAll().execute()).toEqual([]);
	expect(
		(await client.request(apply, upload(bytes, { ...fields, encoding: "utf-8" }))).status,
	).toBe(200);
});

it("returns the same four report arrays for a batch with a rejected contact", async () => {
	const bytes = Buffer.from(`Name,Note\nAda,Hello\nMax,${"x".repeat(20001)}\nBob,Hi\nSkip,`);
	const { fileSha256 } = importPreviewSchema.parse(
		await (await client.request(preview, upload(bytes))).json(),
	);
	const decisions = JSON.stringify([1, 2, 3].map((position) => ({ position, action: "new" })));
	const response = await client.request(apply, upload(bytes, { fileSha256, decisions }));
	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({
		created: [
			{ position: 1, personId: expect.any(String) },
			{ position: 3, personId: expect.any(String) },
		],
		merged: [],
		skipped: [4],
		failed: [{ position: 2, message: expect.stringContaining("Invalid contact field note") }],
	});
});

it("passes request cancellation through to the next import boundary", async () => {
	const controller = new AbortController();
	const rows = Array.from({ length: IMPORT_CHUNK_SIZE + 1 }, (_, i) => `Contact ${i},`);
	const bytes = Buffer.from(["Name,Email", ...rows].join("\n"));
	const { fileSha256, contacts } = importPreviewSchema.parse(
		await (await client.request(preview, upload(bytes))).json(),
	);
	const decisions = JSON.stringify(contacts.map(({ position }) => ({ position, action: "new" })));
	runtime.ctx.events.subscribe(() => controller.abort());
	const response = await client.request(apply, {
		...upload(bytes, { fileSha256, decisions }),
		signal: controller.signal,
	});
	const report = importReportSchema.parse(await response.json());
	expect(report.created).toHaveLength(IMPORT_CHUNK_SIZE);
	expect(report.failed).toEqual([]);
});

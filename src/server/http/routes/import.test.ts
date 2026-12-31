import { afterEach, beforeEach, expect, it } from "vitest";
import { signedInApp, type TestClient } from "../../../../test/helpers/http.ts";
import { person } from "../../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../../test/helpers/runtime.ts";
import { importPreviewSchema, importReportSchema } from "../../../shared/api.ts";
import { bilingual } from "../../../shared/bilingual.ts";
import { personDetailSchema } from "../../../shared/model.ts";
import { decision } from "../../../web/features/admin/import-decision.ts";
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

it("previews, saves and then proposes skipping three vCard 3.0 contacts with English roles and extensions", async () => {
	const file = new File(
		[
			[
				"BEGIN:VCARD",
				"VERSION:3.0",
				"FN;CHARSET=UTF-8:雲小星",
				"N:雲;小星;;;",
				"ORG:雲織;風箏部",
				"TITLE:試飛員",
				"X-COMPANY-ENGLISH-NAME:Cloud Loom",
				"X-DEPARTMENT-ENGLISH:Kites",
				"X-TITLE-ENGLISH:Pilot",
				"TEL;TYPE=WORK:+1 202 555 0101;ext=123",
				"item1.TEL;TYPE=WORK:+1 202 555 0102",
				"item1.X-ABLabel:客服專線",
				"TEL;TYPE=WORK,FAX:+1 202 555 0103",
				"EMAIL;TYPE=INTERNET,WORK:star@example.org",
				"URL;TYPE=WORK:https://cloud.example.org",
				"ADR;TYPE=WORK:;某某大樓;忠孝東路四段547號10樓;信義區;台北市;110;台灣",
				"NOTE:風箏展",
				"CATEGORIES:名片快手,客戶",
				"REV:20261201T090000Z",
				"X-TAX-ID:fictional",
				"END:VCARD",
				"BEGIN:VCARD",
				"VERSION:3.0",
				"FN:月小舟",
				"N:月;小舟;;;",
				"X-COMPANY-ENGLISH-NAME:Moon Raft",
				"X-DEPARTMENT-ENGLISH:Sails",
				"X-TITLE-ENGLISH:Maker",
				"item2.X-ABLabel:值班 分機 567",
				"item2.TEL;TYPE=WORK:+1 202 555 0104 ; EXT=004",
				"NOTE:船展",
				"CATEGORIES:合作",
				"END:VCARD",
				"BEGIN:VCARD",
				"VERSION:3.0",
				"FN:雪小羽",
				"N:雪;小羽;;;",
				"ORG:雪屋 Snow Hut;羽毛部",
				"TITLE:設計師",
				"X-COMPANY-ENGLISH-NAME:Snow Nest",
				"X-DEPARTMENT-ENGLISH:Feathers",
				"X-TITLE-ENGLISH:Designer",
				"item3.TEL;TYPE=WORK:+1 202 555 0105",
				"item3.X-ABLabel:總機 分機 345",
				"NOTE:冬季展",
				"CATEGORIES:客戶",
				"END:VCARD",
				"",
			].join("\r\n"),
		],
		"three.vcf",
		{ type: "text/vcard" },
	);
	async function inspect() {
		const body = new FormData();
		body.set("file", file);
		const response = await client.request(preview, { method: "POST", body });
		expect(response.status).toBe(200);
		return importPreviewSchema.parse(await response.json());
	}
	const first = await inspect();
	const roles = [
		{
			organization: bilingual("雲織", "Cloud Loom"),
			department: bilingual("風箏部", "Kites"),
			title: bilingual("試飛員", "Pilot"),
		},
		{
			organization: bilingual("", "Moon Raft"),
			department: bilingual("", "Sails"),
			title: bilingual("", "Maker"),
		},
		{
			organization: bilingual("雪屋", "Snow Hut"),
			department: bilingual("羽毛部", "Feathers"),
			title: bilingual("設計師", "Designer"),
		},
	];
	const names = ["雲小星", "月小舟", "雪小羽"];
	const tags = [["名片快手", "客戶"], ["合作"], ["客戶"]];
	const phones = [
		{ kind: "phone", value: "+1 202 555 0101", extension: "123", label: "" },
		{ kind: "phone", value: "+1 202 555 0104", extension: "004", label: "值班 分機 567" },
		{ kind: "phone", value: "+1 202 555 0105", extension: "345", label: "總機" },
	];
	const notes = ["風箏展\nTax id: fictional", "船展", "冬季展\nCompany english name: Snow Nest"];
	expect(first.format).toBe("vcard");
	expect(first.contacts.map((row) => decision(row))).toEqual(
		[1, 2, 3].map((position) => ({ position, action: "new" })),
	);
	for (const [i, row] of first.contacts.entries()) {
		expect(row.summary).toMatchObject({
			name: bilingual(names[i]),
			roles: [roles[i]],
			phone: phones[i]?.value,
			tags: tags[i],
		});
	}
	expect(first.contacts.map((row) => row.extras)).toEqual([
		[{ label: "Tax id", value: "fictional" }],
		[],
		[{ label: "Company english name", value: "Snow Nest" }],
	]);
	const body = new FormData();
	body.set("file", file);
	body.set("fileSha256", first.fileSha256);
	body.set("decisions", JSON.stringify(first.contacts.map((row) => decision(row))));
	const response = await client.request(apply, { method: "POST", body });
	expect(response.status).toBe(200);
	const report = importReportSchema.parse(await response.json());
	expect(report).toMatchObject({
		created: [{ position: 1 }, { position: 2 }, { position: 3 }],
		merged: [],
		skipped: [],
		failed: [],
	});
	for (const [i, { personId }] of report.created.entries()) {
		const saved = personDetailSchema.parse(
			await (await client.request(`/api/people/${personId}`)).json(),
		);
		expect(saved).toMatchObject({
			name: bilingual(names[i]),
			note: notes[i],
			contacts: [],
			identities: [
				{
					organization: { name: roles[i]?.organization },
					department: roles[i]?.department,
					titles: [{ title: roles[i]?.title }],
					isPrimary: true,
				},
			],
		});
		expect(saved.tags.map((tag) => tag.name).sort()).toEqual(tags[i]?.toSorted());
		const details = saved.identities[0]?.contacts ?? [];
		expect(details).toHaveLength(i === 0 ? 6 : 1);
		expect(details).toContainEqual(expect.objectContaining(phones[i]));
		if (i === 0) {
			for (const detail of [
				{ kind: "phone", label: "客服專線", value: "+1 202 555 0102", extension: "" },
				{ kind: "fax", value: "+1 202 555 0103" },
				{ kind: "email", value: "star@example.org" },
				{ kind: "website", value: "https://cloud.example.org" },
				{ kind: "address", value: "台灣110台北市信義區忠孝東路四段547號10樓某某大樓" },
			])
				expect(details).toContainEqual(expect.objectContaining(detail));
		}
	}
	const again = await inspect();
	expect(again.contacts.map((row) => row.candidates.map((c) => c.personId))).toEqual(
		report.created.map((row) => [row.personId]),
	);
	expect(again.contacts.map((row) => decision(row))).toEqual(
		[1, 2, 3].map((position) => ({ position, action: "skip" })),
	);
});

it("merging the same vCard twice appends only new note lines under one date", async () => {
	const { ctx } = runtime;
	const original = await savePerson(
		ctx,
		null,
		{
			baseUpdatedAt: null,
			edit: person({ latin: "Kite Tester" }, { note: "Keep\n  Service: sky" }),
		},
		"owner",
	);
	const bytes = Buffer.from(
		"BEGIN:VCARD\nVERSION:3.0\nFN:Kite Tester\nORG:Paper Kite\nX-TAX-ID:０４５９-５２５７\nNOTE:Service: sky\\nService: sea\nX-DESK:West\nEND:VCARD",
	);
	const decisions = JSON.stringify([{ position: 1, action: "merge", personId: original.id }]);
	let after = "";
	for (const pass of [1, 2]) {
		const { fileSha256, contacts } = importPreviewSchema.parse(
			await (await client.request(preview, upload(bytes))).json(),
		);
		expect(contacts[0]).toMatchObject({
			counts: { contacts: 1 },
			extras: [{ label: "Desk", value: "West" }],
		});
		const result = await client.request(apply, upload(bytes, { fileSha256, decisions }));
		expect(importReportSchema.parse(await result.json())).toMatchObject({
			merged: [{ personId: original.id }],
			failed: [],
		});
		const stored = await getPerson(ctx.db, original.id);
		expect(stored.identities[0]?.contacts).toMatchObject([
			{ kind: "other", label: "統一編號", value: "04595257" },
		]);
		if (pass === 1) {
			after = stored.note;
			expect(after).toMatch(/^Keep\n {2}Service: sky\n— .+ —\nService: sea\nDesk: West$/);
		} else expect(stored.note).toBe(after);
	}
});

it.each([
	["CSV", "Name,Email\r\nOrchid Fiction,orchid@example.test\r\n"],
	[
		"vCard",
		"BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Orchid Fiction\r\nEMAIL:orchid@example.test\r\nEND:VCARD\r\n",
	],
])(
	"refreshes a %s merge report after deletion and refuses reuse of the preview",
	async (_, text) => {
		const { ctx } = runtime;
		const bytes = Buffer.from(text);
		const { id } = await savePerson(
			ctx,
			null,
			{ edit: person({ latin: "Orchid Fiction" }), baseUpdatedAt: null },
			"owner",
		);
		const read = async () =>
			importPreviewSchema.parse(await (await client.request(preview, upload(bytes))).json());
		const { fileSha256, contacts } = await read();
		expect(contacts[0]?.candidates).toMatchObject([{ personId: id }]);
		const decisions = JSON.stringify([{ position: 1, action: "merge", personId: id }]);
		const merge = async () =>
			importReportSchema.parse(
				await (await client.request(apply, upload(bytes, { fileSha256, decisions }))).json(),
			);
		const report = await merge();
		expect(report.merged).toEqual([{ position: 1, personId: id }]);
		const refresh = () =>
			client.request("/api/import/report", { method: "POST", body: JSON.stringify(report.merged) });
		expect(await (await refresh()).json()).toEqual(report.merged);
		expect((await client.request(`/api/people/${id}`, { method: "DELETE" })).status).toBe(204);
		expect((await read()).contacts[0]?.candidates).toEqual([]);
		expect(await merge()).toMatchObject({
			merged: [],
			created: [],
			failed: [{ position: 1, message: "Person not found" }],
		});
		expect(await (await refresh()).json()).toEqual([
			{ position: 1, personId: null, reason: "deleted" },
		]);
		expect(await ctx.db.selectFrom("job").select("id").execute()).toEqual([]);
	},
);

it("accepts 500 report positions and rejects 501 and incomplete deletion markers", async () => {
	const entry = { position: 1, personId: null, reason: "deleted" };
	const send = (links: unknown[]) =>
		client.request("/api/import/report", { method: "POST", body: JSON.stringify(links) });
	const full = Array.from({ length: 500 }, (_, i) => ({ ...entry, position: i + 1 }));
	expect(await (await send(full)).json()).toEqual(full);
	expect((await send([...full, entry])).status).toBe(400);
	expect((await send([{ position: 1, personId: null }])).status).toBe(400);
});

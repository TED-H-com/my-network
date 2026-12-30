import { TransactionBuilder } from "kysely";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	embedding,
	insertPhoto,
	photoBytes,
	ScriptedFaceEngine,
} from "../../../test/helpers/faces.ts";
import { contact, identity, person, wangDaming } from "../../../test/helpers/people.ts";
import { createTestRuntime, duringRead, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { Hold, readsTable } from "../../../test/helpers/staging.ts";
import { importPreviewSchema, type ServerEvent } from "../../shared/api.ts";
import { bilingual, displayText } from "../../shared/bilingual.ts";
import { editFromDetail } from "../../shared/edit.ts";
import * as transactions from "../db/util.ts";
import { LEGACY_CSV_HEADERS, toCsv, toGoogleCsv } from "../export/csv.ts";
import { toVCards } from "../export/vcard.ts";
import { IMPORT_ENCODINGS, IMPORT_FORMATS } from "../import/types.ts";
import { applyImport, IMPORT_CHUNK_SIZE, previewImport } from "./import.ts";
import { archivePerson, deletePerson } from "./lifecycle.ts";
import { mergePeople } from "./merge.ts";
import { getPerson, savePerson } from "./people.ts";
import { writeSetting } from "./settings.ts";
import { createTag } from "./tags.ts";

const at = "2026-12-26T18:30:00.000Z";
let runtime: TestRuntime;
let engine: ScriptedFaceEngine;
const events: ServerEvent[] = [];

beforeEach(async () => {
	engine = new ScriptedFaceEngine();
	runtime = await createTestRuntime(
		{ MYNETWORK_TIME_ZONE: "Asia/Taipei" },
		{ now: () => new Date(at), faces: engine },
	);
	events.length = 0;
	runtime.ctx.events.subscribe((event) => events.push(event));
});
afterEach(async () => runtime.dispose());

async function exportedPerson() {
	const current = identity(
		{ local: "樹木", latin: "Grove" },
		[{ local: "經理", latin: "Manager" }],
		{
			isPrimary: true,
			startDate: "2022-01-01",
			note: "Main office",
			contacts: [contact("email", "ada@example.com")],
		},
	);
	current.titles.push({ id: null, title: bilingual("助理", "Assistant"), isCurrent: false });
	const past = identity({ local: "海洋", latin: "Ocean" }, [], {
		isCurrent: false,
		startDate: "2018-06-01",
		endDate: "2021-12-31",
		note: "Former office",
		titles: [{ id: null, title: bilingual("顧問", "Advisor"), isCurrent: false }],
	});
	const edit = person(
		{ local: "林小美", latin: "Ada Lin" },
		{
			identities: [current, past],
			note: "Met at lunch",
			tags: [{ name: "Trade", category: "industry", source: "user" }],
			lastContactedDate: "2026-01-20",
			nextFollowupDate: "2027-01-01",
			nextFollowupNote: "Call",
		},
	);
	return savePerson(runtime.ctx, null, { edit, baseUpdatedAt: null }, "owner");
}

it("keeps the candidate headline with the name during import preview", async () => {
	const saved = await exportedPerson();
	const bytes = Buffer.from(toCsv([saved]));
	let reads = 0;
	const result = await duringRead(
		runtime,
		new Hold((node) => readsTable("person")(node) && ++reads === 2),
		(reader) => previewImport(reader.ctx, bytes),
		() => deletePerson(runtime.ctx, saved.id, { deleteCards: false }, "owner"),
	);
	expect(result.contacts[0]?.candidates).toMatchObject([
		{
			personId: saved.id,
			displayName: "林小美",
			headline: { title: bilingual("經理", "Manager") },
		},
	]);
});

it.each(["3.0", "4.0", "csv"] as const)(
	"imports a real %s export with role and follow-up history",
	async (version) => {
		const { ctx } = runtime;
		const original = await exportedPerson();
		const bytes = Buffer.from(
			version === "csv"
				? toCsv([original])
				: toVCards([original], {
						version,
						layout: "person",
						productId: "-//My Network//1//EN",
						prefer: "local",
						photos: new Map([[original.id, await photoBytes()]]),
					}),
		);
		const preview = await previewImport(ctx, bytes);
		expect(preview.format).toBe(version === "csv" ? "my-network-csv" : "vcard");
		expect(preview.contacts[0]).toMatchObject({
			position: 1,
			summary: {
				name: original.name,
				roles: [
					{
						organization: bilingual("樹木", "Grove"),
						title: bilingual("經理", "Manager"),
						isCurrent: true,
					},
					{ organization: bilingual("海洋", "Ocean"), isCurrent: false },
				],
				email: "ada@example.com",
			},
			counts: { roles: 2, photo: version !== "csv", note: true, tags: 1 },
			candidates: [
				{
					personId: original.id,
					displayName: "林小美",
					headline: { title: bilingual("經理", "Manager") },
					reasons: expect.arrayContaining(["name_and_organization", "email"]),
				},
			],
		});
		engine.next({ vector: embedding({ 0: 1 }) });
		const report = await applyImport(
			ctx,
			bytes,
			{ fileSha256: preview.fileSha256, decisions: [{ position: 1, action: "new" }] },
			"owner",
		);
		expect(report.failed).toEqual([]);
		const id = report.created[0]?.personId ?? "";
		expect(id).not.toBe(original.id);
		const copy = await getPerson(ctx.db, id);
		expect(copy).toMatchObject({
			name: original.name,
			note: original.note,
			lastContactedDate: original.lastContactedDate,
			nextFollowupDate: original.nextFollowupDate,
			nextFollowupNote: original.nextFollowupNote,
			tags: [{ name: "Trade", category: "industry" }],
			identities: [
				{
					cardIds: [],
					isCurrent: true,
					note: "Main office",
					startDate: "2022-01-01",
					titles: [
						{ title: bilingual("經理", "Manager"), isCurrent: true },
						{ title: bilingual("助理", "Assistant"), isCurrent: false },
					],
				},
				{
					cardIds: [],
					isCurrent: false,
					note: "Former office",
					startDate: "2018-06-01",
					endDate: "2021-12-31",
					titles: [{ title: bilingual("顧問", "Advisor"), isCurrent: false }],
				},
			],
		});
		if (version !== "csv") {
			expect(copy.photos).toMatchObject([
				{ cardId: null, personId: id, faces: [{ personId: id }] },
			]);
			expect(copy.faces).toHaveLength(1);
		}
		expect(events).toEqual([{ type: "person", personId: id }]);
	},
);

it("merges a native export through a former id without replacing stored data", async () => {
	const { ctx } = runtime;
	const source = await exportedPerson();
	const bytes = Buffer.from(toCsv([source]));
	const edit = person(
		{ latin: "Ada L." },
		{
			identities: [
				identity({ latin: "Grove" }, [{ latin: "Founder" }], {
					startDate: "2011-01-01",
					note: "Original",
					contacts: [contact("phone", "0912345678")],
				}),
			],
			note: "Private",
			nextFollowupDate: "2026-12-28",
			nextFollowupNote: "Mail",
			tags: [{ name: "Local", category: "custom", source: "ai" }],
		},
	);
	const stored = await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
	const alias = await savePerson(
		ctx,
		null,
		{ edit: person({ latin: "Ada L." }), baseUpdatedAt: null },
		"owner",
	);
	await mergePeople(ctx, stored.id, alias.id, "owner");
	const report = await applyImport(
		ctx,
		bytes,
		{
			fileSha256: (await previewImport(ctx, bytes)).fileSha256,
			decisions: [{ position: 1, action: "merge", personId: alias.id }],
		},
		"owner",
	);
	expect(report).toEqual({
		created: [],
		merged: [{ position: 1, personId: stored.id }],
		skipped: [],
		failed: [],
	});
	const merged = await getPerson(ctx.db, stored.id);
	expect(merged).toMatchObject({
		name: bilingual("林小美", "Ada L."),
		note: "Private\n— 匯入 2026-12-27 —\nMet at lunch",
		lastContactedDate: source.lastContactedDate,
		nextFollowupDate: edit.nextFollowupDate,
		nextFollowupNote: "Mail",
		identities: [
			{
				id: stored.identities[0]?.id,
				cardIds: [],
				startDate: "2011-01-01",
				note: "Original\nMain office",
				titles: [
					{
						id: stored.identities[0]?.titles[0]?.id,
						title: bilingual("", "Founder"),
						isCurrent: true,
					},
					{ title: bilingual("經理", "Manager"), isCurrent: true },
					{ title: bilingual("助理", "Assistant"), isCurrent: false },
				],
				contacts: [{ value: "0912345678" }, { value: "ada@example.com" }],
			},
			{ isCurrent: false, note: "Former office", endDate: "2021-12-31" },
		],
	});
	expect(merged.tags).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ name: "Local", source: "ai" }),
			expect.objectContaining({ name: "Trade" }),
		]),
	);
});

it("reads Google CSV and preserves Latin-only addresses and names for display", async () => {
	const { ctx } = runtime;
	const street = "29 Main Street, London";
	const edit = person(
		{ latin: "Ada West" },
		{
			contacts: [
				contact("address", "", { valueLatin: street }),
				contact("email", "ada@example.com"),
			],
		},
	);
	const original = await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
	const bytes = Buffer.from(toGoogleCsv([original], { prefer: "latin" }));
	const preview = await previewImport(ctx, bytes);
	expect(preview.format).toBe("google-csv");
	expect(preview.contacts[0]?.summary.name).toEqual(bilingual("", "Ada West"));
	const result = await applyImport(
		ctx,
		bytes,
		{ fileSha256: preview.fileSha256, decisions: [{ position: 1, action: "new" }] },
		"owner",
	);
	const saved = await getPerson(ctx.db, result.created[0]?.personId ?? "");
	expect(saved.name).toEqual(edit.name);
	expect(displayText(saved.name)).toBe("Ada West");
	const address = saved.contacts.find((c) => c.kind === "address");
	expect(address).toMatchObject({ value: "", valueLatin: street });
	expect(displayText(bilingual(address?.value, address?.valueLatin))).toBe(street);
});

it("translates standard extras, preserves custom labels, and appends in the owner's language", async () => {
	const { ctx } = runtime;
	const bytes = Buffer.from(
		"Name,E-mail 1 - Value,Birthday,Event 1 - Label,Event 1 - Value,Custom Field 2 - Label,Custom Field 2 - Value,Notes,Photo\nAda,a@example.com,1980-02-01,Anniversary,2000-03-04,Club ID,007,Hello,https://example.com/photo",
	);
	const preview = await previewImport(ctx, bytes);
	expect(preview.contacts[0]).toMatchObject({
		extras: [
			{ label: "Birthday", value: "1980-02-01" },
			{ label: "Anniversary", value: "2000-03-04" },
			{ label: "Club ID", value: "007" },
		],
		skipped: ["Photo is a link and was not fetched"],
	});
	const { fileSha256 } = preview;
	const result = await applyImport(
		ctx,
		bytes,
		{ fileSha256, decisions: [{ position: 1, action: "new" }] },
		"owner",
	);
	const personId = result.created[0]?.personId ?? "";
	const note = "Hello\n生日: 1980-02-01\n紀念日: 2000-03-04\nClub ID: 007";
	expect((await getPerson(ctx.db, personId)).note).toBe(note);
	await writeSetting(ctx.db, at, "preferences", {
		showLocalNumbers: true,
		language: "en",
		defaultRegion: "GB",
	});
	await applyImport(
		ctx,
		bytes,
		{ fileSha256, decisions: [{ position: 1, action: "merge", personId }] },
		"owner",
	);
	expect((await getPerson(ctx.db, personId)).note).toBe(
		`${note}\n— Imported 2026-12-27 —\nBirthday: 1980-02-01\nAnniversary: 2000-03-04`,
	);
});

it("refuses a note one character over the merge limit without writing a partial line", async () => {
	const { ctx } = runtime;
	const heading = "\n— 匯入 2026-12-27 —\n";
	const original = await savePerson(
		ctx,
		null,
		{
			baseUpdatedAt: null,
			edit: person({ latin: "Kite Tester" }, { note: "a".repeat(20000 - heading.length - 1) }),
		},
		"owner",
	);
	for (const text of ["ab", "a"]) {
		const bytes = Buffer.from(`Name,Note\nKite Tester,${text}`);
		const { fileSha256 } = await previewImport(ctx, bytes);
		const result = await applyImport(
			ctx,
			bytes,
			{ fileSha256, decisions: [{ position: 1, action: "merge", personId: original.id }] },
			"owner",
		);
		expect(result.failed).toHaveLength(text.length - 1);
		expect((await getPerson(ctx.db, original.id)).note).toBe(
			text === "a" ? original.note + heading + text : original.note,
		);
	}
});

it("keeps a tax ID separate from a desk code with identical digits", async () => {
	const { ctx } = runtime;
	const bytes = Buffer.from(
		"BEGIN:VCARD\nVERSION:3.0\nFN:Kite Tester\nORG:Paper Kite\nitem1.X-OTHER-CONTACT:04595257\nitem1.X-ABLabel:Desk\nX-TAX-ID:04595257\nEND:VCARD",
	);
	const { fileSha256 } = await previewImport(ctx, bytes);
	const result = await applyImport(
		ctx,
		bytes,
		{ fileSha256, decisions: [{ position: 1, action: "new" }] },
		"owner",
	);
	const stored = await getPerson(ctx.db, result.created[0]?.personId ?? "");
	expect(stored.identities[0]?.contacts.map((row) => row.label).sort()).toEqual([
		"Desk",
		"統一編號",
	]);
});

it("flags both sides of normalized in-file matches without treating colleagues as duplicates", async () => {
	const { ctx } = runtime;
	const stored = await savePerson(ctx, null, { edit: wangDaming(), baseUpdatedAt: null }, "owner");
	const bytes = Buffer.from(
		[
			"Name,Company,Phone,Email,Other",
			"David Wang,Example Technology,0912345678,David.Wang@example.com,1",
			"Ada,Example Technology,+886912345678,,2",
			"Another,Other,,david.wang@EXAMPLE.COM,3",
			"Wang David,Other,,,4",
			"Alice,Example Technology,,,5",
			"張偉,臺灣積體電路,,,6",
			"张伟,台湾积体电路,,,7",
		].join("\n"),
	);
	const preview = await previewImport(ctx, bytes);
	expect(preview.unmappedColumns).toEqual(["Other"]);
	expect(preview.contacts.map((row) => row.duplicatePosition)).toEqual([2, 1, 1, 1, null, 7, 6]);
	expect(preview.contacts[0]?.candidates).toMatchObject([
		{
			personId: stored.id,
			reasons: expect.arrayContaining(["email", "mobile", "name_and_organization"]),
		},
	]);
	expect(preview.contacts[0]?.summary.phone).toBe("0912345678");
	expect(events).toEqual([]);
	expect(await ctx.db.selectFrom("person").select("id").execute()).toEqual([{ id: stored.id }]);
});

it("applies decisions in file order, skips omissions and continues after individual errors", async () => {
	const { ctx } = runtime;
	const archived = await savePerson(
		ctx,
		null,
		{ edit: person({ latin: "Old" }), baseUpdatedAt: null },
		"owner",
	);
	await archivePerson(ctx, archived.id, "owner");
	const tag = await createTag(ctx, { name: "Co-Worker", category: "relationship" }, "owner");
	const bytes = Buffer.from(
		"Name,Tags\nFirst,coworker;Team\nBad,Skipped\nNo,\nAlso no,\nMissing,\nLast,Team",
	);
	const result = await applyImport(
		ctx,
		bytes,
		{
			fileSha256: (await previewImport(ctx, bytes)).fileSha256,
			decisions: [
				{ position: 6, action: "new" },
				{ position: 2, action: "merge", personId: archived.id },
				{ position: 1, action: "new" },
				{ position: 3, action: "skip" },
				{ position: 5, action: "merge", personId: "missing" },
			],
		},
		"owner",
	);
	expect(result.skipped).toEqual([3, 4]);
	expect(result.created.map((c) => c.position)).toEqual([1, 6]);
	expect(result.failed).toMatchObject([
		{ position: 2, message: expect.stringContaining("active") },
		{ position: 5, message: "Person not found" },
	]);
	expect(events).toEqual([{ type: "person", personId: result.created[0]?.personId }]);
	const first = await getPerson(ctx.db, result.created[0]?.personId ?? "");
	expect(first.tags).toEqual(
		expect.arrayContaining([
			expect.objectContaining(tag),
			expect.objectContaining({ name: "Team", category: "custom" }),
		]),
	);
	expect((await getPerson(ctx.db, archived.id)).name).toEqual(archived.name);
});

it("reports a photo failure with the committed person's id and still publishes the change", async () => {
	const { ctx } = runtime;
	const bytes = Buffer.from(
		"BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Ada\r\nPHOTO;ENCODING=b;TYPE=JPEG:/9j/AA==\r\nEND:VCARD\r\n",
	);
	const report = await applyImport(
		ctx,
		bytes,
		{
			fileSha256: (await previewImport(ctx, bytes)).fileSha256,
			decisions: [{ position: 1, action: "new" }],
		},
		"owner",
	);
	expect(report.created).toHaveLength(1);
	expect(report.failed).toMatchObject([
		{ position: 1, message: "Contact saved, but the photo could not be processed" },
	]);
	expect(events).toEqual([{ type: "person", personId: report.created[0]?.personId }]);
});

it("keeps the browser's supported formats and encodings in sync with the parser", () => {
	expect(importPreviewSchema.shape.encoding.options).toEqual(IMPORT_ENCODINGS);
	expect(importPreviewSchema.shape.format.options).toEqual(IMPORT_FORMATS);
});

it("keeps past jobs and separate departments at the same organisation distinct on merge", async () => {
	const { ctx } = runtime;
	const company = { latin: "Example" };
	const edit = person(
		{ latin: "Sam" },
		{
			identities: [
				identity(company, [{ latin: "Manager" }], { department: bilingual("", "Sales") }),
			],
		},
	);
	const existing = await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
	const incoming = person(
		{ latin: "Sam" },
		{
			identities: [
				identity(company, [{ latin: "Advisor" }], { department: bilingual("", "Research") }),
				identity(company, [{ latin: "Assistant" }], {
					department: bilingual("", "Sales"),
					isCurrent: false,
					endDate: "2022-06-30",
				}),
			],
		},
	);
	const source = await savePerson(ctx, null, { edit: incoming, baseUpdatedAt: null }, "owner");
	const bytes = Buffer.from(toCsv([source]));
	for (let attempt = 0; attempt < 2; attempt++) {
		const report = await applyImport(
			ctx,
			bytes,
			{
				fileSha256: (await previewImport(ctx, bytes)).fileSha256,
				decisions: [{ position: 1, action: "merge", personId: existing.id }],
			},
			"owner",
		);
		expect(report.failed).toEqual([]);
		const merged = await getPerson(ctx.db, existing.id);
		expect(merged.identities).toMatchObject([
			{
				department: bilingual("", "Sales"),
				isCurrent: true,
				endDate: null,
				titles: [{ title: bilingual("", "Manager") }],
			},
			{
				department: bilingual("", "Research"),
				isCurrent: true,
				titles: [{ title: bilingual("", "Advisor") }],
			},
			{
				department: bilingual("", "Sales"),
				isCurrent: false,
				endDate: "2022-06-30",
				titles: [{ title: bilingual("", "Assistant") }],
			},
		]);
	}
});

it.each([
	{ nextFollowupDate: "2027-01-05", nextFollowupNote: "" },
	{ nextFollowupDate: null, nextFollowupNote: "Call first" },
])("keeps an existing follow-up together on merge ($nextFollowupDate)", async (followup) => {
	const { ctx } = runtime;
	const edit = person({ latin: "Ada" }, followup);
	const stored = await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
	const bytes = Buffer.from(
		toCsv([{ ...stored, nextFollowupDate: "2027-03-01", nextFollowupNote: "Send contract" }]),
	);
	const { fileSha256 } = await previewImport(ctx, bytes);
	const report = await applyImport(
		ctx,
		bytes,
		{ fileSha256, decisions: [{ position: 1, action: "merge", personId: stored.id }] },
		"owner",
	);
	expect(report.failed).toEqual([]);
	expect(await getPerson(ctx.db, stored.id)).toMatchObject(followup);
});

it("offers only active merge targets in the preview", async () => {
	const { ctx } = runtime;
	const edit = person({ latin: "Ada West" });
	const old = await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
	await archivePerson(ctx, old.id, "owner");
	const active = await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
	const preview = await previewImport(ctx, Buffer.from("Name,Email\nAda West,ada@example.com"));
	expect(preview.contacts[0]?.candidates.map((c) => c.personId)).toEqual([active.id]);
});

it("merging a vCard twice stores one normalized photo and scans one face", async () => {
	const { ctx } = runtime;
	const original = await exportedPerson();
	const bytes = Buffer.from(
		toVCards([original], {
			version: "3.0",
			layout: "person",
			productId: "-//My Network//1//EN",
			prefer: "local",
			photos: new Map([[original.id, await photoBytes()]]),
		}),
	);
	const { fileSha256 } = await previewImport(ctx, bytes);
	for (let n = 0; n < 2; n++) {
		engine.next({ vector: embedding({ 0: 1 }) });
		const report = await applyImport(
			ctx,
			bytes,
			{ fileSha256, decisions: [{ position: 1, action: "merge", personId: original.id }] },
			"owner",
		);
		expect(report.failed).toEqual([]);
	}
	const merged = await getPerson(ctx.db, original.id);
	expect(merged.photos).toHaveLength(1);
	expect(merged.faces).toHaveLength(1);
});

it("uses default write isolation and logs the cause of an unexpected contact failure", async () => {
	const { ctx } = runtime;
	const bytes = Buffer.from("Name,Email\nAda,ada@example.com\nBob,bob@example.com");
	const { fileSha256 } = await previewImport(ctx, bytes);
	const error = new Error("database unavailable");
	const log = vi.spyOn(ctx.log, "error");
	using isolation = vi.spyOn(TransactionBuilder.prototype, "setIsolationLevel");
	const fail = () => {
		throw error;
	};
	// Both the batch and the first individual save fail.
	vi.spyOn(ctx.db, "transaction").mockImplementationOnce(fail).mockImplementationOnce(fail);
	const report = await applyImport(
		ctx,
		bytes,
		{
			fileSha256,
			decisions: [
				{ position: 1, action: "new" },
				{ position: 2, action: "new" },
			],
		},
		"owner",
	);
	expect(report.failed).toEqual([{ position: 1, message: "Could not save this contact" }]);
	expect(report.created).toMatchObject([{ position: 2 }]);
	expect
		.soft(log)
		.toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ error, position: 1 }));
	expect(isolation).not.toHaveBeenCalled();
});

async function allNew(bytes: Buffer) {
	const { contacts, fileSha256 } = await previewImport(runtime.ctx, bytes);
	return {
		fileSha256,
		decisions: contacts.map(({ position }) => ({ position, action: "new" as const })),
	};
}

it("rejects edits loaded before an import fills a shared organization kind", async () => {
	const { ctx } = runtime;
	const edit = person(
		{ latin: "Sam" },
		{ identities: [identity({ latin: "Grove" }, [], { organizationKind: "other" })] },
	);
	const p = await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
	const bytes = Buffer.from("BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Jo\r\nORG:Grove\r\nEND:VCARD\r\n");
	const report = await applyImport(ctx, bytes, await allNew(bytes), "owner");
	expect(report.created).toHaveLength(1);
	expect((await getPerson(ctx.db, p.id)).identities[0]?.organization?.kind).toBe("company");
	await expect(
		savePerson(ctx, p.id, { edit: editFromDetail(p), baseUpdatedAt: p.updatedAt }, "owner"),
	).rejects.toMatchObject({ code: "conflict" });
});

function addressBook(count: number) {
	return Buffer.from(
		[
			"Name,Company,Email,Tags",
			...Array.from({ length: count }, (_, i) => `Person ${i},Grove,p${i}@example.test,Team`),
		].join("\n"),
	);
}

it.each([-1, 0, 1])(
	"commits and notifies once per chunk at the boundary offset %i",
	async (offset) => {
		const { ctx } = runtime;
		const count = IMPORT_CHUNK_SIZE + offset;
		const bytes = addressBook(count);
		const options = await allNew(bytes);
		const transactions = vi.spyOn(ctx.db, "transaction");
		using reads = vi.spyOn(TransactionBuilder.prototype, "setAccessMode");
		const report = await applyImport(ctx, bytes, options, "owner");
		expect(report.failed).toEqual([]);
		expect(report.created).toHaveLength(count);
		const expected = Math.ceil(count / IMPORT_CHUNK_SIZE);
		// One final read-only snapshot for the report, independent of batch count.
		expect(reads).toHaveBeenCalledExactlyOnceWith("read only");
		expect(transactions).toHaveBeenCalledTimes(expected + 1);
		expect(events).toHaveLength(expected);
		expect(
			await ctx.db.selectFrom("tag").select("name").where("name", "=", "Team").execute(),
		).toHaveLength(1);
		expect(await ctx.db.selectFrom("organization").select("id").execute()).toHaveLength(1);
	},
);

it("rechecks committed file rows when deletion wins before the report snapshot", async () => {
	const { ctx } = runtime;
	const target = await exportedPerson();
	const bytes = Buffer.from(
		"Name,Email\r\nOrchid Fiction,orchid@example.test\r\nFern Fiction,fern@example.test",
	);
	const { fileSha256 } = await previewImport(ctx, bytes);
	const snapshot = transactions.readTransaction;
	using read = vi
		.spyOn(transactions, "readTransaction")
		.mockImplementationOnce(async (db, work) => {
			const created = await db
				.selectFrom("person")
				.select("id")
				.where("id", "!=", target.id)
				.executeTakeFirstOrThrow();
			await deletePerson(ctx, target.id, { deleteCards: false }, "owner");
			await deletePerson(ctx, created.id, { deleteCards: false }, "owner");
			return snapshot(db, work);
		});
	const report = await applyImport(
		ctx,
		bytes,
		{
			fileSha256,
			decisions: [
				{ action: "merge", position: 1, personId: target.id },
				{ action: "new", position: 2 },
			],
		},
		"owner",
	);
	expect(read).toHaveBeenCalledOnce();
	expect(report).toMatchObject({
		merged: [{ position: 1, personId: null, reason: "deleted" }],
		created: [{ position: 2, personId: null, reason: "deleted" }],
		failed: [],
	});
});
it("stops between chunks and reports only the committed prefix on cancellation", async () => {
	const { ctx } = runtime;
	const controller = new AbortController();
	ctx.events.subscribe(() => controller.abort());
	const bytes = addressBook(IMPORT_CHUNK_SIZE + 1);
	const report = await applyImport(
		ctx,
		bytes,
		{ ...(await allNew(bytes)), signal: controller.signal },
		"owner",
	);
	expect(report).toEqual({ created: expect.any(Array), merged: [], skipped: [], failed: [] });
	expect(report.created.map((r) => r.position)).toEqual(
		Array.from({ length: IMPORT_CHUNK_SIZE }, (_, i) => i + 1),
	);
	expect(events).toHaveLength(1);
	expect(await ctx.db.selectFrom("person").select("id").orderBy("id").execute()).toEqual(
		report.created.map((r) => ({ id: r.personId })),
	);
});

it("rolls back a failed chunk and retries each row without leaking tags or changes", async () => {
	const { ctx } = runtime;
	await ctx.db.schema
		.createIndex("unique_import_name")
		.on("person")
		.column("name_latin")
		.unique()
		.execute();
	const bytes = Buffer.from(
		"Name,Company,Tags\nAda,Grove,Team\nAda,Rejected,Unused\nBob,Grove,team",
	);
	const options = await allNew(bytes);
	const transactions = vi.spyOn(ctx.db, "transaction");
	const report = await applyImport(ctx, bytes, options, "owner");
	expect(transactions).toHaveBeenCalledTimes(4 + 1); // failed batch, three retries and report snapshot
	expect(report.created.map((r) => r.position)).toEqual([1, 3]);
	expect(report.failed).toEqual([{ position: 2, message: "Could not save this contact" }]);
	expect(await ctx.db.selectFrom("organization").select("name_latin").execute()).toEqual([
		{ name_latin: "Grove" },
	]);
	expect(
		await ctx.db.selectFrom("tag").select("id").where("name", "=", "Unused").execute(),
	).toEqual([]);
	expect(
		await ctx.db.selectFrom("change_log").select("id").where("action", "=", "import").execute(),
	).toHaveLength(2);
	expect(events).toHaveLength(1);
});

it("keeps file order across new people and repeated merges into the same person", async () => {
	const { ctx } = runtime;
	const { id } = await savePerson(
		ctx,
		null,
		{ edit: person({ latin: "Ada" }), baseUpdatedAt: null },
		"owner",
	);
	const bytes = Buffer.from(
		"Name,Note,Tags\nFirst,,Team\nAda,Lunch,team\nLast,,Next\nAda,Call,NEXT",
	);
	const { fileSha256 } = await previewImport(ctx, bytes);
	const report = await applyImport(
		ctx,
		bytes,
		{
			fileSha256,
			decisions: [
				{ position: 1, action: "new" },
				{ position: 2, action: "merge", personId: id },
				{ position: 3, action: "new" },
				{ position: 4, action: "merge", personId: id },
			],
		},
		"owner",
	);
	expect(report.failed).toEqual([]);
	expect(report.merged.map((r) => r.position)).toEqual([2, 4]);
	const saved = await getPerson(ctx.db, id);
	expect(saved.note).toMatch(/Lunch[\s\S]*Call/);
	expect(saved.tags.map((t) => t.name)).toEqual(["Next", "Team"]);
	const changes = await ctx.db
		.selectFrom("change_log")
		.select("entity_id")
		.where("action", "=", "import")
		.orderBy("id")
		.execute();
	expect(changes.map((c) => c.entity_id)).toEqual([
		report.created[0]?.personId,
		id,
		report.created[1]?.personId,
		id,
	]);
	expect(events).toHaveLength(1);
});

// Canonicalize each table's ids in creation order, reusing the same mapping inside
// snapshots and foreign keys. Keep log order, per-contact groups and every text field.
async function importState({ ctx: { db } }: TestRuntime) {
	const tables = {
		person: await db.selectFrom("person").selectAll().orderBy("id").execute(),
		organization: await db.selectFrom("organization").selectAll().orderBy("id").execute(),
		identity: await db.selectFrom("identity").selectAll().orderBy("id").execute(),
		title: await db.selectFrom("identity_title").selectAll().orderBy("id").execute(),
		contact: await db.selectFrom("contact_point").selectAll().orderBy("id").execute(),
		tag: await db.selectFrom("tag").selectAll().orderBy("id").execute(),
		links: await db
			.selectFrom("person_tag")
			.selectAll()
			.orderBy("person_id")
			.orderBy("tag_id")
			.execute(),
		changes: await db.selectFrom("change_log").selectAll().orderBy("id").execute(),
	};
	const ids = new Map<string, string>();
	const normalized = JSON.stringify(tables, (key, value) =>
		key === "created_at" || key === "updated_at" ? undefined : value,
	).replace(/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/g, (id) => {
		const alias = ids.get(id) ?? `id-${ids.size}`;
		ids.set(id, alias);
		return alias;
	});
	return JSON.parse(normalized);
}

it("matches individual saves for bilingual history, search, tags, extras and an invalid row", async () => {
	const original = await exportedPerson();
	const native = toVCards([original], {
		version: "3.0",
		layout: "person",
		productId: "-//My Network//1//EN",
		prefer: "local",
	});
	const card = (...lines: string[]) =>
		["BEGIN:VCARD", "VERSION:3.0", ...lines, "END:VCARD", ""].join("\r\n");
	const bytes = Buffer.from(
		[
			card(
				"FN:Jo",
				"ORG:Grove",
				"TEL;TYPE=WORK:02 2345 6789 ext 123",
				"CATEGORIES:Zebra,Trade,台北",
				"BDAY:1980-02-03",
			),
			card("FN:Broken", `NOTE:${"x".repeat(20001)}`, "ORG:Unused", "CATEGORIES:Unused"),
			`${native.trimEnd()}\r\n`,
			card(
				"FN:林愛 May Lin",
				"ORG:Grove Inc.",
				"TITLE:主任 Director",
				"ADR;TYPE=WORK:;;台北市信義路1號;;;;",
				"ADR;TYPE=HOME:;;10 Main St;;;;",
				"CATEGORIES:zebra,臺北,Alpha",
				"NOTE:Met in Taipei",
				"EMAIL:may@example.test",
			),
		].join(""),
	);
	const options = await allNew(bytes);
	expect(options.decisions).toHaveLength(4);
	const run = async (individual: boolean) => {
		const target = await createTestRuntime();
		try {
			const { ctx } = target;
			await createTag(ctx, { name: "Trade", category: "industry" }, "owner");
			await createTag(ctx, { name: "Trade", category: "custom" }, "owner");
			const transactions = vi.spyOn(ctx.db, "transaction");
			// Force the real rollback/replay path to exercise the original single-person writer.
			if (individual)
				transactions.mockImplementationOnce(() => {
					throw new Error("retry individually");
				});
			const report = await applyImport(ctx, bytes, options, "token:book");
			expect(transactions).toHaveBeenCalledTimes((individual ? 5 : 1) + 1); // plus the report snapshot
			expect(report.created.map((r) => r.position)).toEqual([1, 3, 4]);
			expect(report.failed).toEqual([
				{ position: 2, message: expect.stringContaining("Invalid contact field note") },
			]);
			const state = await importState(target);
			expect(state.person[0].note).toContain("1980-02-03");
			expect(state.person[1].next_followup_note).toBe("Call");
			expect(state.title).toContainEqual(expect.objectContaining({ is_current: 0 }));
			expect(state.contact).toContainEqual(expect.objectContaining({ kind: "address" }));
			expect(state.changes).toContainEqual(
				expect.objectContaining({ action: "fill", actor: "token:book" }),
			);
			expect(state.tag).not.toContainEqual(expect.objectContaining({ name: "Unused" }));
			return state;
		} finally {
			await target.dispose();
		}
	};
	expect(await run(false)).toEqual(await run(true));
});

it("keeps the history snapshot identical to stored text around an embedded NUL", async () => {
	const { ctx } = runtime;
	const bytes = Buffer.from("Name,Note\nFirst,Hello\nA\u0000da,Meet\u0000ing\nLast,Goodbye");
	const report = await applyImport(ctx, bytes, await allNew(bytes), "owner");
	expect(report.created).toHaveLength(3);
	const id = report.created[1]?.personId ?? "";
	const entry = await ctx.db
		.selectFrom("change_log")
		.select("after_json")
		.where("entity_id", "=", id)
		.executeTakeFirstOrThrow();
	const saved = await getPerson(ctx.db, id);
	expect(saved).toMatchObject({ name: { latin: "Ada" }, note: "Meeting" });
	expect(JSON.parse(entry.after_json ?? "null")).toMatchObject({
		name: saved.name,
		note: saved.note,
	});
});

it("batches preview reads while keeping each row's evidence and in-file peers separate", async () => {
	const { ctx } = runtime;
	const stored = await savePerson(ctx, null, { edit: wangDaming(), baseUpdatedAt: null }, "owner");
	const bytes = Buffer.from(
		[
			"Name,Email",
			"David Wang,",
			...Array.from({ length: 400 }, (_, i) => `Test ${i},test${i}@example.test`),
			"Other,david.wang@example.com",
			"Wang David,",
		].join("\n"),
	);
	const reads = vi.spyOn(ctx.db, "selectFrom");
	const { contacts } = await previewImport(ctx, bytes);
	expect(reads.mock.calls.length).toBeLessThan(25);
	expect(contacts[0]).toMatchObject({
		duplicatePosition: 403,
		candidates: [{ personId: stored.id, reasons: ["name"] }],
	});
	expect(contacts[400]?.candidates).toEqual([]);
	expect(contacts[401]?.candidates).toMatchObject([{ personId: stored.id, reasons: ["email"] }]);
	expect(contacts[402]).toMatchObject({
		duplicatePosition: 1,
		candidates: contacts[0]?.candidates,
	});
});

it("labels unnamed matches by nickname, organisation or id and prefers English when selected", async () => {
	const { ctx } = runtime;
	await writeSetting(ctx.db, at, "preferences", {
		showLocalNumbers: true,
		language: "en",
		defaultRegion: "GB",
	});
	const expected = [];
	const rows = ["Name,Email"];
	for (const [index, edit] of [
		person({ local: "林玉", latin: "Yu Lin" }),
		person({}, { nickname: "Pip" }),
		person({}, { identities: [identity({ local: "海灣", latin: "Bay" }, [])] }),
		person({}),
	].entries()) {
		const email = `desk${index}@bay.example`;
		edit.contacts.push(contact("email", email));
		const saved = await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
		const displayName = ["Yu Lin", "Pip", "Bay"][index] ?? saved.id;
		expected.push({ duplicatePosition: null, candidates: [{ personId: saved.id, displayName }] });
		rows.push(
			`${["Blue Lake Desk One", "One Desk Lake Blue", "Desk Three", "Desk Four"][index]},${email}`,
		);
	}
	expect((await previewImport(ctx, Buffer.from(rows.join("\n")))).contacts).toMatchObject(expected);
});

it("rejects a broken replacement or duplicate decisions and publishes nothing for skips", async () => {
	const { ctx } = runtime;
	const bytes = Buffer.from("Name,Email\nYu Lin,yu@example.org");
	const { fileSha256 } = await previewImport(ctx, bytes);
	await expect(
		applyImport(ctx, Buffer.alloc(0), { fileSha256, decisions: [] }, "owner"),
	).rejects.toMatchObject({ code: "conflict" });
	await expect(
		applyImport(
			ctx,
			bytes,
			{
				fileSha256,
				decisions: [
					{ position: 1, action: "new" },
					{ position: 1, action: "skip" },
				],
			},
			"owner",
		),
	).rejects.toMatchObject({ code: "bad_request" });
	expect(await applyImport(ctx, bytes, { fileSha256, decisions: [] }, "owner")).toEqual({
		created: [],
		merged: [],
		skipped: [1],
		failed: [],
	});
	expect(events).toEqual([]);
	expect(await ctx.db.selectFrom("person").select("id").execute()).toEqual([]);
});

it("skips a legacy CSV role with only a current flag", async () => {
	const { ctx } = runtime;
	const columns = LEGACY_CSV_HEADERS;
	const bytes = Buffer.from(
		[
			columns.join(","),
			columns
				.map((k) => (k === "name_latin" ? "Yu Lin" : k === "is_current" ? "true" : ""))
				.join(","),
		].join("\n"),
	);
	const { fileSha256 } = await previewImport(ctx, bytes);
	const result = await applyImport(
		ctx,
		bytes,
		{ fileSha256, decisions: [{ position: 1, action: "new" }] },
		"owner",
	);
	const [created] = result.created;
	if (!created?.personId) throw new Error("Missing import");
	expect(await getPerson(ctx.db, created.personId)).toMatchObject({
		name: { latin: "Yu Lin" },
		identities: [],
	});
});

it("does not attach an imported portrait after its owner was archived", async () => {
	const { ctx } = runtime;
	const bytes = Buffer.from(
		`BEGIN:VCARD\nVERSION:3.0\nFN:Kai Yu\nPHOTO;ENCODING=b;TYPE=JPEG:${(await photoBytes()).toString("base64")}\nEND:VCARD`,
	);
	const { fileSha256 } = await previewImport(ctx, bytes);
	const hold = new Hold(readsTable("person_photo"));
	const saving = applyImport(
		{ ...ctx, db: ctx.db.withPlugin(hold) },
		bytes,
		{ fileSha256, decisions: [{ position: 1, action: "new" }] },
		"owner",
	);
	await hold.reached;
	try {
		const row = await ctx.db.selectFrom("person").select("id").executeTakeFirstOrThrow();
		await archivePerson(ctx, row.id, "owner");
	} finally {
		hold.release();
	}
	const result = await saving;
	expect(result.created).toHaveLength(1);
	expect(result.failed).toEqual([
		{ position: 1, message: "Contact saved, but the photo could not be processed" },
	]);
	expect(await ctx.db.selectFrom("person_photo").select("id").execute()).toEqual([]);
});

it("merges an exported stored JPEG without re-encoding it", async () => {
	const { ctx } = runtime;
	const original = await exportedPerson();
	const photoId = await insertPhoto(ctx, { personId: original.id });
	const { original_sha } = await ctx.db
		.selectFrom("person_photo")
		.select("original_sha")
		.where("id", "=", photoId)
		.executeTakeFirstOrThrow();
	const bytes = Buffer.from(
		toVCards([original], {
			version: "4.0",
			layout: "person",
			productId: "-//My Network//1//EN",
			prefer: "local",
			photos: new Map([[original.id, await ctx.blobs.get(original_sha)]]),
		}),
	);
	const { fileSha256, contacts } = await previewImport(ctx, bytes);
	expect(contacts[0]?.counts.photo).toBe(true);
	const result = await applyImport(
		ctx,
		bytes,
		{ fileSha256, decisions: [{ position: 1, action: "merge", personId: original.id }] },
		"owner",
	);
	expect(result.failed).toEqual([]);
	expect((await getPerson(ctx.db, original.id)).photos).toMatchObject([
		{ id: photoId, originalSha: original_sha },
	]);
});

it("keeps a former title past when a preceding title column contains only spaces", async () => {
	const { ctx } = runtime;
	const fields: Record<string, string> = {
		name_latin: "Yu Lin",
		organization_latin: "Bay",
		titles_latin: "   ",
		past_titles_latin: "Editor",
	};
	const bytes = Buffer.from(
		[LEGACY_CSV_HEADERS.join(","), LEGACY_CSV_HEADERS.map((k) => fields[k] ?? "").join(",")].join(
			"\n",
		),
	);
	const { fileSha256, contacts } = await previewImport(ctx, bytes);
	expect(contacts[0]?.summary.roles[0]?.title).toEqual(bilingual());
	const result = await applyImport(
		ctx,
		bytes,
		{ fileSha256, decisions: [{ position: 1, action: "new" }] },
		"owner",
	);
	const [created] = result.created;
	if (!created?.personId) throw new Error("Missing import");
	expect((await getPerson(ctx.db, created.personId)).identities[0]?.titles).toMatchObject([
		{ title: { latin: "Editor" }, isCurrent: false },
	]);
});

it("file preview never combines a former email match and a later name match", async () => {
	const { ctx } = runtime;
	const before = person({ latin: "Ana" }, { contacts: [contact("email", "shared@example.org")] });
	const after = person({ latin: "Ben" }, { contacts: [contact("email", "other@example.org")] });
	const saved = await savePerson(ctx, null, { edit: before, baseUpdatedAt: null }, "owner");
	const file = Buffer.from("First Name,E-mail 1 - Value\r\nBen,shared@example.org\r\n");
	const read = async (reader: TestRuntime) =>
		(await previewImport(reader.ctx, file)).contacts[0]?.candidates;
	const first = await read(runtime);
	expect(first).toMatchObject([{ displayName: "Ana", reasons: ["email"] }]);
	const result = await duringRead(runtime, new Hold(readsTable("contact_point")), read, () =>
		savePerson(ctx, saved.id, { edit: after, baseUpdatedAt: saved.updatedAt }, "owner"),
	);
	const last = await read(runtime);
	expect(last).toMatchObject([{ displayName: "Ben", reasons: ["name"] }]);
	expect(result).toEqual(first);
});

it("reads organization matches and candidate headlines together, then refreshes the next preview batch", async () => {
	const { ctx } = runtime;
	const edit = person(
		{ latin: "Ana" },
		{ identities: [identity({ latin: "Grove" }, [{ latin: "Editor" }])] },
	);
	const saved = await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
	const bytes = Buffer.from(`First Name,Organization Name\r\n${"Ana,Grove\r\n".repeat(401)}`);
	const result = await duringRead(
		runtime,
		new Hold(readsTable("organization")),
		(reader) => previewImport(reader.ctx, bytes),
		() => deletePerson(ctx, saved.id, { deleteCards: false }, "owner"),
	);
	expect(result.contacts[0]?.summary.roles[0]?.organizationMatch?.id).toBe(
		saved.identities[0]?.organization?.id,
	);
	expect(result.contacts[0]?.candidates).toMatchObject([
		{
			personId: saved.id,
			reasons: ["name", "name_and_organization"],
			headline: { title: { latin: "Editor" } },
		},
	]);
	expect(result.contacts[400]).toMatchObject({ duplicatePosition: 1, candidates: [] });
});

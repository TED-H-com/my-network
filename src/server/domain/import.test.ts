import { TransactionBuilder } from "kysely";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { embedding, photoBytes, ScriptedFaceEngine } from "../../../test/helpers/faces.ts";
import { contact, identity, person, wangDaming } from "../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { importPreviewSchema, type ServerEvent } from "../../shared/api.ts";
import { bilingual, displayText } from "../../shared/bilingual.ts";
import { toCsv, toGoogleCsv } from "../export/csv.ts";
import { toVCards } from "../export/vcard.ts";
import { IMPORT_ENCODINGS, IMPORT_FORMATS } from "../import/types.ts";
import { applyImport, previewImport } from "./import.ts";
import { archivePerson } from "./lifecycle.ts";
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
	await writeSetting(ctx.db, at, "preferences", { language: "en", defaultRegion: "GB" });
	await applyImport(
		ctx,
		bytes,
		{ fileSha256, decisions: [{ position: 1, action: "merge", personId }] },
		"owner",
	);
	expect((await getPerson(ctx.db, personId)).note).toBe(
		`${note}\n— Imported 2026-12-27 —\nHello\nBirthday: 1980-02-01\nAnniversary: 2000-03-04\nClub ID: 007`,
	);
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
	expect(events).toEqual(result.created.map(({ personId }) => ({ type: "person", personId })));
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
	expect(report.failed).toMatchObject([{ position: 1, message: expect.stringContaining("photo") }]);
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
	vi.spyOn(ctx.db, "transaction").mockImplementationOnce(() => {
		throw error;
	});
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

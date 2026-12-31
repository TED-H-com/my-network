import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { googleFixture } from "../../../test/helpers/google.ts";
import { legacyPersonMerge } from "../../../test/helpers/legacy-merge.ts";
import { contact, identity, person } from "../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { bilingual } from "../../shared/bilingual.ts";
import type { PersonEdit } from "../../shared/edit.ts";
import type { PersonDetail } from "../../shared/model.ts";
import type { AppContext } from "../context.ts";
import { googleStatus, googleWorker, queueReceive, queueSend } from "../google/jobs.ts";
import { googlePerson } from "../google/mapping.ts";
import { currentMerge } from "./changelog.ts";
import { deletePerson } from "./lifecycle.ts";
import { mergePeople, undoMergePeople } from "./merge.ts";
import type { PersonMergeRecord } from "./merge-record.ts";
import { projectedValues, transferred } from "./merge-values.ts";
import { getPerson, savePerson } from "./people.ts";
import { getReviewRow, reviewPayload } from "./review.ts";

const add = async (ctx: AppContext, edit: PersonEdit) =>
	(await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner")).id;
const keeper = (extra?: Partial<PersonEdit>) => person({ local: "林美晴" }, extra);
const source = (extra?: Partial<PersonEdit>) => person({ latin: "David Wang" }, extra);
const role = (department = "", note = "") =>
	identity({ latin: "Atlas" }, [{ latin: "Lead" }], {
		department: bilingual("", department),
		note,
	});

type Merge = Awaited<ReturnType<typeof mergePeople>>;
function project(record: Merge, detail?: PersonDetail) {
	return projectedValues(record.originals, transferred(record), record.mergeId, undefined, detail);
}

describe("values carried by a contact merge", () => {
	let runtime: TestRuntime;
	let ctx: AppContext;
	beforeEach(async () => {
		runtime = await createTestRuntime();
		ctx = runtime.ctx;
	});
	afterEach(async () => {
		await runtime.dispose();
	});

	async function merge(from: Partial<PersonEdit>, into: Partial<PersonEdit> = {}) {
		return mergePeople(ctx, await add(ctx, keeper(into)), await add(ctx, source(from)), "owner");
	}
	async function beforeSnapshots(record: Merge) {
		await legacyPersonMerge(ctx.db, record.mergedId, "before snapshots");
		const row = await currentMerge(ctx.db, record.mergedId, "merge");
		expect.assert(row?.after_json);
		const history = JSON.parse(row.after_json) as PersonMergeRecord;
		return projectedValues(history.originals, transferred(history), row.group_id);
	}

	it("selects the copied full name or its separate family and given columns independently", async () => {
		const { columns } = project(await merge({}));
		expect(columns("names", { familyName: "David Wang", givenName: "Meiching" })).toEqual([
			"familyName",
		]);
		expect(
			columns("names", { familyName: "Wang", givenName: "David", phoneticFamilyName: "Lin" }),
		).toEqual(["familyName", "givenName"]);
		expect(columns("names", { familyName: "Lin", givenName: "David" })).toEqual(["givenName"]);
	});

	it("tracks unsplit Google given names and historical spaced CJK splits for erasure", async () => {
		const { columns } = project(await merge({ reading: "Kite" }));
		expect(columns("names", { phoneticFamilyName: "Kite" })).toEqual(["phoneticFamilyName"]);
		expect(columns("names", { givenName: "David Wang 林美晴" }, { split: 10 })).toEqual([
			"givenName",
		]);
		expect(columns("names", { givenName: "David Wangford" })).toEqual([]);
		expect(
			columns("names", { middleName: "David Wang", phoneticFamilyName: "David Wang" }),
		).toEqual([]);
		for (const latin of ["Kite\nTest Club", "紙鳶 Club", "Atlas"]) {
			const saved = project(await merge({ name: bilingual("", latin) }));
			expect(saved.columns("names", { familyName: "Club", givenName: "Atla" })).toEqual([]);
		}
		const previous = project(
			await merge({ name: bilingual("測試　紙鳶") }, { name: bilingual("", "Kite") }),
		);
		expect(previous.columns("names", { familyName: "測試", givenName: "紙鳶" })).toEqual([
			"familyName",
			"givenName",
		]);
	});

	it("requires a space at the recorded split and whole script boundaries on unmarked names", async () => {
		const { columns } = project(await merge({}));
		const family = (familyName: string, split?: number) =>
			columns("names", { familyName }, { split });
		expect(family("David Wang 林美晴", 10)).toEqual(["familyName"]);
		expect(family("David Wang-Lin", 10)).toEqual([]);
		expect(family("林美晴 David Wang")).toEqual(["familyName"]);
		expect(family("David Wangford")).toEqual([]);
	});

	it("selects only the exact transferred nickname", async () => {
		const { columns } = project(await merge({ nickname: "Davy" }));
		expect(columns("nicknames", { value: "Davy" })).toEqual(["value"]);
		expect(columns("nicknames", { value: "Dave" })).toEqual([]);
	});

	it("matches all consecutive contributed paragraphs only inside the personal note", async () => {
		const note = "Studio visit\n\nCall on Friday";
		const { matches } = project(await merge({ note }));
		expect(matches("biographies", `Plans\n\n${note}\n\nLater`)).toBe(true);
		expect(matches("biographies", "Studio visit\n\nCall on Monday")).toBe(false);
		const fact = "Last contacted: 2026-02-03";
		const written = project(await merge({ note: fact }, { lastContactedDate: "2026-02-03" }));
		expect(written.matches("biographies", fact, { noteLength: 0 })).toBe(false);
		expect(written.matches("biographies", fact, { noteLength: fact.length })).toBe(true);
	});

	const copiedNote = "Schedule orchid delivery tomorrow morning";

	it("leaves a full note visible in other fields when the keeper repeats it after undo", async () => {
		const record = await merge({ note: copiedNote });
		await undoMergePeople(ctx, record.mergedId, "owner");
		const detail = await getPerson(ctx.db, record.keptId);
		expect(project(record).copied.filter.hidden(copiedNote)).toBe(true);
		detail.note = `Calendar reminder: ${copiedNote}`;
		expect(project(record, detail).copied.filter.hidden(copiedNote)).toBe(false);
	});

	it("detects a copied phrase but not a shared word before undo loads the keeper", async () => {
		const { overlapsNote } = project(await merge({ note: copiedNote }));
		expect(overlapsNote("Reminder: orchid delivery tomorrow")).toBe(true);
		expect(overlapsNote("New delivery instructions")).toBe(false);
	});

	it("keeps an active WeChat handle visible when it matches a copied nickname", async () => {
		const nickname = "SaffronSparrow";
		const record = await merge({ nickname }, { contacts: [contact("wechat", nickname)] });
		await undoMergePeople(ctx, record.mergedId, "owner");
		const detail = await getPerson(ctx.db, record.keptId);
		expect(project(record).copied.filter.hidden(nickname)).toBe(true);
		expect(project(record, detail).copied.filter.hidden(nickname)).toBe(false);
	});

	it("selects only the filled department script when the keeper changes its translation", async () => {
		const record = await merge({ identities: [role("Research")] }, { identities: [role()] });
		const { columns } = project(record);
		const job = { name: "Atlas", title: "Lead", department: "研發 Research" };
		expect(columns("organizations", job, { split: 2 })).toEqual(["department"]);
		expect(
			columns("organizations", { ...job, department: "研發 Research Lab" }, { split: 2 }),
		).toEqual([]);
	});

	it("treats the employer and contact details as possible matches for a whole role without snapshots", async () => {
		const job = role("Research");
		job.contacts.push(contact("email", "david@example.org"), contact("line", "@DavidW"));
		const record = await merge({ identities: [job] });
		const old = await beforeSnapshots(record);
		expect(old.columns("organizations", { name: "Atlas" })).toEqual([
			"name",
			"title",
			"department",
		]);
		expect(old.columns("emailAddresses", { value: "david@example.org" })).toEqual(["value"]);
		expect(old.matches("biographies", "line: @DavidW")).toBe(true);
		expect(project(record).columns("emailAddresses", { value: "lin@example.org" })).toEqual([]);
	});

	it("uses only role headings to start a summary and keeps unrelated indented details", async () => {
		const { matches } = project(
			await merge({ identities: [role("", "Night shift")] }, { identities: [role()] }),
		);
		expect(matches("biographies", "Primary identity: Atlas\n  Note: Night shift")).toBe(true);
		expect(matches("biographies", "Primary identity: Atlas\n  Note: Day shift")).toBe(false);
		expect(matches("biographies", "Occasion: Atlas\n  Note: Night shift")).toBe(false);
	});

	it("recognizes an exported multiline role note as one complete contribution", async () => {
		const record = await merge(
			{ identities: [role("", "Night shift\r\nCall first")] },
			{ identities: [role()] },
		);
		const mapped = googlePerson(await getPerson(ctx.db, record.keptId), "en");
		const origin = mapped.origin("biographies");
		const { matches } = project(record);
		expect(matches("biographies", mapped.fields.biographies, origin)).toBe(true);
		expect(
			matches(
				"biographies",
				"Primary identity: Atlas\n  Note: Night shift\n    Email first",
				origin,
			),
		).toBe(false);
	});

	it("uses the summary role ID after a rename and distinguishes another job at the same employer", async () => {
		const record = await merge(
			{ identities: [role("", "Night shift")] },
			{ identities: [role(), role("Sales", "Day shift")] },
		);
		const [fill] = record.identityFields;
		expect.assert(fill);
		const other = (await getPerson(ctx.db, record.keptId)).identities.find((r) => r.id !== fill.id);
		expect.assert(other);
		const { matches } = project(record);
		expect(
			matches("biographies", "Primary identity: North\n  Note: Night shift", {
				summaryIds: [[fill.id]],
			}),
		).toBe(true);
		expect(
			matches("biographies", "Other identity: Atlas — Sales\n  Note: Night shift", {
				summaryIds: [[other.id]],
			}),
		).toBe(false);
	});

	it("recognizes a moved title by summary ID or conservatively by indentation without snapshots", async () => {
		const job = identity({ latin: "Atlas" }, [{ latin: "Lead" }, { latin: "Director" }]);
		const record = await merge({ identities: [job] }, { identities: [role()] });
		const [title] = record.titles;
		expect.assert(title);
		const [target] = (await getPerson(ctx.db, record.keptId)).identities;
		expect.assert(target);
		const summary = "Primary identity: Atlas\n  Title: Chair";
		const { matches } = project(record);
		expect(matches("biographies", summary, { summaryIds: [[target.id, title.id]] })).toBe(true);
		expect(matches("biographies", summary, { summaryIds: [[target.id]] })).toBe(false);
		// Robustness for incomplete history. The release without snapshots did not fold roles.
		const old = await beforeSnapshots(record);
		expect(old.matches("biographies", summary)).toBe(true);
		expect(old.matches("biographies", "Primary identity: Atlas")).toBe(false);
	});

	it("matches the dialled extension and the exact printed website and account in their own fields", async () => {
		const record = await merge({
			contacts: [
				contact("phone", "1234", { extension: "56" }),
				contact("website", "https://atlas.example.org"),
				contact("line", "@DavidW"),
			],
		});
		const { matches } = project(record);
		expect(matches("phoneNumbers", { value: "1234,56" })).toBe(true);
		expect(matches("urls", { value: "https://atlas.example.org" })).toBe(true);
		expect(matches("urls", { value: "atlas.example.org" })).toBe(false);
		expect(matches("biographies", "line: @DavidW")).toBe(true);
		expect(matches("biographies", "line: davidw")).toBe(false);
	});

	it("uses normalized email, website and account values when only the Latin field was filled", async () => {
		const record = await merge({
			contacts: [
				contact("email", "", { valueLatin: "David@Example.org" }),
				contact("website", "", { valueLatin: "https://Atlas.example.org/about" }),
				contact("line", "", { valueLatin: "@DavidW" }),
			],
		});
		const { matches } = project(record);
		expect(matches("emailAddresses", { value: "david@example.org" })).toBe(true);
		expect(matches("urls", { value: "atlas.example.org/about" })).toBe(true);
		expect(matches("biographies", "line: davidw")).toBe(true);
	});

	it("excludes the intermediate keeper's own contact from a later transfer", async () => {
		const first = await merge(
			{ contacts: [contact("email", "david@example.org")] },
			{ contacts: [contact("email", "lin@example.org")] },
		);
		const second = await mergePeople(
			ctx,
			await add(ctx, person({ latin: "Alex Chen" })),
			first.keptId,
			"owner",
		);
		// Erasure follows only IDs that crossed both merges (cleanOnward).
		const onward = transferred(second);
		const original = transferred(first);
		for (const id of onward.ids) if (!original.ids.has(id)) onward.ids.delete(id);
		const { matches } = projectedValues(second.originals, onward, second.mergeId);
		expect(matches("emailAddresses", { value: "lin@example.org" })).toBe(false);
		expect(matches("emailAddresses", { value: "david@example.org" })).toBe(true);
	});
});

describe("Google agreements and questions about a transfer", () => {
	const fixture = googleFixture();

	async function sendMerged(into: PersonEdit, from: PersonEdit) {
		const { ctx, connect } = fixture();
		await connect();
		const record = await mergePeople(ctx, await add(ctx, into), await add(ctx, from), "owner");
		await queueSend(ctx);
		await googleWorker(ctx).idle();
		expect((await googleStatus(ctx)).last).toMatchObject({ created: 1, failed: 0 });
		return record;
	}

	function link(record: Merge) {
		return fixture()
			.ctx.db.selectFrom("google_link")
			.select(["resource_name", "baseline_json"])
			.where("person_id", "=", record.keptId)
			.executeTakeFirstOrThrow();
	}

	async function receive(record: Merge, edit: Record<string, unknown>) {
		const { ctx, control } = fixture();
		control.google.edit((await link(record)).resource_name, edit);
		await queueReceive(ctx);
		await googleWorker(ctx).idle();
		expect((await googleStatus(ctx)).lastReceive).toMatchObject({ changed: 1, failed: 0 });
		const row = await ctx.db
			.selectFrom("review_item")
			.selectAll()
			.where("person_id", "=", record.keptId)
			.where("kind", "in", ["google_update", "google_conflict"])
			.where("status", "=", "open")
			.executeTakeFirstOrThrow();
		expect.assert(row.kind === "google_update" || row.kind === "google_conflict");
		return { row, payload: reviewPayload(row, row.kind) };
	}

	it("erases a multiline role note from the keeper's Google agreement after undo and deletion", async () => {
		const { ctx } = fixture();
		const record = await sendMerged(
			keeper({ identities: [role()] }),
			source({ identities: [role("", "Night shift\nCall first")] }),
		);
		await undoMergePeople(ctx, record.mergedId, "owner");
		expect((await link(record)).baseline_json).toContain("Night shift\\n    Call first");
		await deletePerson(ctx, record.mergedId, { deleteCards: true }, "owner");
		const { baseline_json } = await link(record);
		expect(baseline_json).not.toMatch(/Night shift|Call first/);
		expect(baseline_json).toContain("Atlas");
	});

	it("prefers a destination ID over a shared employer and falls back to the employer without an ID", async () => {
		const { ctx } = fixture();
		const record = await sendMerged(
			keeper({ identities: [role("Sales")] }),
			source({ identities: [role("Research")] }),
		);
		const { row, payload } = await receive(record, {
			emailAddresses: [{ type: "work", value: "desk@example.org" }],
		});
		expect(payload.received?.destinations).toEqual([{ value: "desk@example.org", role: "Atlas" }]);
		expect(payload.destinationRoleId).toBeTruthy();
		const values = project(record);
		expect(values.inReview(row, payload)).toBe(false);
		// An older preview can have just the displayed employer.
		expect(values.inReview(row, { ...payload, destinationRoleId: undefined })).toBe(true);
		await undoMergePeople(ctx, record.mergedId, "owner");
		expect(await getReviewRow(ctx.db, row.id)).toEqual(row);
	});

	it("associates a returned contact agreement only with the merge that sent it", async () => {
		const { ctx } = fixture();
		const first = await sendMerged(
			person({ latin: "Meiching Lin" }),
			source({ contacts: [contact("mobile", "+886912345678")] }),
		);
		await undoMergePeople(ctx, first.mergedId, "owner");
		const { row, payload } = await receive(first, {
			phoneNumbers: [{ type: "Mobile", value: "+886923456789" }],
		});
		const [phone] = first.contacts;
		expect.assert(phone);
		expect(payload.agreements?.[phone.id]?.written).toBeTruthy();
		const second = await mergePeople(ctx, first.keptId, first.mergedId, "owner");
		expect(second.contacts.map(({ id }) => id)).toEqual([phone.id]);
		expect(project(first).inReview(row, payload, true)).toBe(true);
		expect(project(second).inReview(row, payload, true)).toBe(false);
	});
});

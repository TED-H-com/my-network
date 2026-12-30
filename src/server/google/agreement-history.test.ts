import { expect, it } from "vitest";
import { googleLeaseFixture } from "../../../test/helpers/google-lease.ts";
import { contact, identity, person } from "../../../test/helpers/people.ts";
import { editFromDetail, type PersonEdit } from "../../shared/edit.ts";
import { archivePerson, deletePerson } from "../domain/lifecycle.ts";
import { mergePeople, undoMergePeople } from "../domain/merge.ts";
import { projectedValues, transferred } from "../domain/merge-values.ts";
import { getPerson, savePerson } from "../domain/people.ts";
import { reviewPayload } from "../domain/review.ts";
import { answerReviewItem } from "../domain/review-actions.ts";
import { type Fields, fieldNames, mask } from "./fields.ts";
import { eraseBaseline } from "./mapping.ts";

const { fixture, add, send, receive, link, questions, conflict, duringHold } = googleLeaseFixture();
const david = { latin: "David Wang" };
const meiching = { latin: "Meiching Lin" };
const evan = { latin: "Evan Chen" };
const own = "+886912111222";
const second = "+886911555666";
const third = "+886955000111";
const replacement = "+886933777888";
const mobile = (value: string) => ({ type: "Mobile", value });
const phones = (...numbers: string[]) => numbers.map((value) => contact("mobile", value));
const read = ["POST /token", "GET /v1/contactGroups", "GET /v1/people:batchGet"];
const update = "/v1/people:batchUpdateContacts";

function requests() {
	const { control } = fixture();
	const start = control.requests.length;
	return () => control.requests.slice(start).map(({ method, path }) => `${method} ${path}`);
}

async function sendUpdate(name: string, changes: Fields) {
	const { control } = fixture();
	const before = control.google.contacts.get(name);
	expect.assert(before);
	const fields = Object.fromEntries(fieldNames.map((key) => [key, before[key] ?? []]));
	const calls = requests();
	control.enqueue({}, {}, {}, { hold: "request" });
	const sending = send();
	await duringHold(update, async () => {
		expect(control.requests.at(-1)?.body).toEqual({
			contacts: {
				[name]: {
					...fields,
					...changes,
					resourceName: name,
					etag: before.etag,
					metadata: { sources: [{ type: "CONTACT", id: name.slice(7), etag: before.etag }] },
				},
			},
			updateMask: mask,
			readMask: `${mask},metadata`,
			sources: ["READ_SOURCE_TYPE_CONTACT"],
		});
	});
	expect(await sending).toMatchObject({ updated: 1, conflicts: 0, failed: 0 });
	expect(calls()).toEqual([...read, `POST ${update}`]);
	expect(control.google.contacts.get(name)).toMatchObject(changes);
}

async function setup(extra: Partial<PersonEdit> = {}) {
	const keeper = await add(person(david, extra));
	expect(await send()).toMatchObject({ created: 1 });
	const name = (await link(keeper)).resource_name;
	const { ctx, control } = fixture();
	const saved = async () => JSON.parse((await link(keeper)).baseline_json);
	async function restore(baseline: Fields) {
		await ctx.db
			.updateTable("google_link")
			.set({ baseline_json: JSON.stringify(baseline) })
			.where("person_id", "=", keeper)
			.execute();
	}
	async function edit(change: (edit: PersonEdit) => void) {
		const current = await getPerson(ctx.db, keeper);
		const edit = editFromDetail(current);
		change(edit);
		await savePerson(ctx, keeper, { edit, baseUpdatedAt: current.updatedAt }, "owner");
	}
	return { keeper, name, ctx, control, saved, restore, edit };
}

async function erase(id: string) {
	const calls = requests();
	await deletePerson(fixture().ctx, id, { deleteCards: true }, "owner");
	expect(calls()).toEqual([]);
}

async function decide(decision: "take_google" | "keep_google") {
	const { row, answer } = await conflict();
	await answerReviewItem(fixture().ctx, row.id, { ...answer, decision }, "owner");
	return reviewPayload(row, "google_conflict");
}

async function mergedPhones(two = false) {
	const data = await setup({ contacts: phones(own) });
	const { keeper, ctx, saved } = data;
	const source = await add(person(meiching, { contacts: phones(second) }));
	const other = two ? await add(person(evan, { contacts: phones(third) })) : undefined;
	await mergePeople(ctx, keeper, source, "owner");
	if (other) await mergePeople(ctx, keeper, other, "owner");
	expect(await send()).toMatchObject({ updated: 1 });
	const merged = (await saved()).phoneNumbers;
	expect(merged.google).toEqual((two ? [own, second, third] : [own, second]).map(mobile));
	if (other) await undoMergePeople(ctx, other, "owner");
	await undoMergePeople(ctx, source, "owner");
	return { ...data, source, other, merged };
}

it("asks before a missing returned number could be confused with two new Google numbers", async () => {
	const { keeper, source, name, control, ctx, saved } = await mergedPhones();
	await archivePerson(ctx, source, "owner");
	const before = await saved();
	const rows = [own, third, replacement].map(mobile);
	const { person: remote } = control.google.edit(name, { phoneNumbers: rows });
	const calls = requests();
	expect(await send()).toMatchObject({ updated: 0, conflicts: 1 });
	expect(calls()).toEqual(read);
	const { row } = await conflict();
	expect(row.person_id).toBe(keeper);
	const payload = reviewPayload(row, "google_conflict");
	expect(payload.mine).toEqual({ phones: { entries: [], orderOnly: true } });
	expect(payload.google).toEqual(payload.mine);
	expect(payload.take).toEqual({
		before: { phones: { entries: [], removed: [mobile(second)] } },
		after: { phones: { entries: [], added: rows.slice(1) } },
		manual: ["phones"],
		destinations: rows.slice(1).map(({ value }) => ({ value, role: null })),
		updateTime: remote.metadata.sources[0]?.updateTime,
	});
	expect(await saved()).toEqual(before);
	expect(control.google.contacts.get(name)?.phoneNumbers).toEqual(rows);
});

const north = (department = "") =>
	identity({ latin: "North" }, [{ latin: "Buyer" }], {
		department: { local: "", latin: department },
		isPrimary: true,
	});

const dept = "Private Dept";

it("does not splice an unrelated agreement when removing a carried number Google restored", async () => {
	const { control, edit, name, saved } = await setup({ contacts: phones(own, second) });
	const desk = { type: "Desk", value: second };
	await edit((e) => {
		const phone = e.contacts[1];
		expect.assert(phone);
		phone.label = "Home";
	});
	control.google.edit(name, { phoneNumbers: [desk] });
	expect(await send()).toMatchObject({ conflicts: 1 });
	const payload = await decide("keep_google");
	expect(payload.google).toEqual({ phones: { entries: [desk] } });
	const kept = (await saved()).phoneNumbers;
	expect(kept.google).toEqual([desk]);
	expect(kept.carried).toEqual({ 0: mobile(own) });
	await edit((e) => {
		e.contacts.shift();
	});
	control.google.edit(name, { phoneNumbers: [mobile(own), desk, mobile(third)] });
	await sendUpdate(name, { phoneNumbers: [desk, mobile(third)] });
	expect((await saved()).phoneNumbers).toEqual({
		...kept,
		contactIds: kept.contactIds.slice(1),
		mine: kept.mine.slice(1),
		carried: { 0: desk },
		written: expect.any(String),
	});
	expect(await receive()).toMatchObject({ changed: 1 });
	const open = (await questions()).filter((q) => q.status === "open");
	expect(open.map((q) => q.kind)).toEqual(["google_update"]);
	expect.assert(open[0]);
	const question = reviewPayload(open[0], "google_update");
	expect(question.mine).toEqual({ phones: { entries: [] } });
	expect(question.google).toEqual({ phones: { entries: [], added: [mobile(third)] } });
});

it.each(["TEXT_PLAIN", "TEXT_HTML", "empty"])(
	"shows the extra contact's single %s biography in the merge question",
	async (contentType) => {
		const { ctx, control } = fixture();
		const keeper = await add();
		const note = "Meet at the Taipei office.";
		const source = await add(person(meiching, { note }));
		await send();
		const { resource_name: name } = await link(source);
		const biography =
			contentType === "empty" ? { contentType: "TEXT_PLAIN" } : { value: note, contentType };
		const { person: remote } = control.google.edit(name, { biographies: [biography] });
		await mergePeople(ctx, keeper, source, "owner");
		const calls = requests();
		await send();
		const open = (await questions()).filter((q) => q.status === "open");
		expect(open.map((q) => q.kind)).toEqual(["google_merged"]);
		expect.assert(open[0]);
		const payload = reviewPayload(open[0], "google_merged");
		expect(payload).toEqual({
			contributors: [keeper, source].sort(),
			mergedId: source,
			mergedName: meiching.latin,
			linkedResourceName: name,
			resourceName: name,
			etag: remote.etag,
			hash: expect.any(String),
			deferred: false,
			google: {
				name: { entries: [{ givenName: "Meiching", familyName: "Lin" }] },
				notes: contentType === "TEXT_HTML" ? { entries: [biography] } : (biography.value ?? ""),
			},
		});
		await answerReviewItem(
			ctx,
			open[0].id,
			{ action: "google_merged", decision: "keep", hash: payload.hash },
			"owner",
		);
		expect(calls()).toEqual([...read, `POST ${update}`, "POST /token", "GET /v1/people:batchGet"]);
		expect(control.google.contacts.get(name)).toEqual(remote);
	},
);

async function legacyMerge(keeper: string, source: string) {
	const { ctx } = fixture();
	const { mergeId, ...record } = await mergePeople(ctx, keeper, source, "owner");
	delete record.originals;
	await ctx.db
		.updateTable("change_log")
		.set({ after_json: JSON.stringify(record) })
		.where("entity_type", "=", "merge")
		.where("group_id", "=", mergeId)
		.execute();
}

it("drops an unreadable biography containing a copied phrase unless the keeper owns it", async () => {
	const { ctx } = fixture();
	const note = "Schedule orchid delivery tomorrow morning";
	const keeper = await add(person(david, { note: "Office hours" }));
	const source = await add(person(meiching, { note }));
	const record = await mergePeople(ctx, keeper, source, "owner");
	await undoMergePeople(ctx, source, "owner");
	const detail = await getPerson(ctx.db, keeper);
	// A numeric update time makes the agreement unreadable, but its Google text survives.
	const raw = {
		biographies: {
			mine: [],
			google: [{ value: "Reminder: orchid delivery tomorrow" }],
			updateTime: 3,
		},
	};
	function clean(keeperNote: string) {
		const values = projectedValues(
			record.originals,
			transferred(record),
			record.mergeId,
			undefined,
			{
				...detail,
				note: keeperNote,
			},
		);
		return JSON.parse(eraseBaseline(ctx.masterKey, JSON.stringify(raw), values));
	}
	expect(clean(`Calendar reminder: ${note}`)).toEqual(raw);
	expect(clean(detail.note).biographies).toBeUndefined();
});

it("discards an unreadable biography when Send mine finishes after legacy undo and deletion", async () => {
	const { ctx, keeper, name, saved, control } = await setup({ note: "Meet in Taipei." });
	const secret = "Private clinic appointment.";
	const source = await add(person(meiching, { note: secret }));
	await legacyMerge(keeper, source);
	// Google echoes an extra malformed biography alongside the primary we replace.
	const extra = { value: 42 };
	control.google.edit(name, { biographies: [{ value: "Meet in Tainan." }, extra] });
	expect(await send()).toMatchObject({ conflicts: 1 });
	const { row, answer } = await conflict();
	const payload = reviewPayload(row, "google_conflict");
	const combined = { value: `Meet in Taipei.\n\n${secret}`, contentType: "TEXT_PLAIN" };
	expect(payload.mine).toEqual({ notes: combined.value });
	expect(payload.google).toEqual({ notes: "Meet in Tainan." });
	const calls = requests();
	control.enqueue({}, {}, {}, { hold: "request" });
	const done = expect(
		answerReviewItem(ctx, row.id, { ...answer, decision: "send_mine" }, "owner"),
	).rejects.toMatchObject({ code: "conflict" });
	const live = await duringHold(update, async () => {
		fixture().advance(46_000);
		await undoMergePeople(ctx, source, "owner");
		await erase(source);
		return saved();
	});
	await done;
	expect(calls()).toEqual([
		"POST /token",
		"GET /v1/people:batchGet",
		"GET /v1/contactGroups",
		`POST ${update}`,
	]);
	expect(control.google.contacts.get(name)?.biographies).toEqual([combined, extra]);
	expect(await saved()).toEqual({ ...live, biographies: undefined });
	expect(JSON.stringify([await questions(), await saved()])).not.toContain(secret);
	expect((await getPerson(ctx.db, keeper)).note).toBe("Meet in Taipei.");
});

// Restores preserve baseline_json as text. These older or incomplete snapshots
// still pass the field schema, even when a parallel list is shorter.

const localJob = { name: "North", title: "Buyer", department: "Purchasing" };
const googleJob = { name: "North", title: "VP", department: dept };

it("preserves a department reviewed before a later merge filled the same value", async () => {
	const { keeper, ctx, name, control, saved } = await setup({ identities: [north()] });
	control.google.edit(name, { organizations: [googleJob] });
	expect(await receive()).toMatchObject({ changed: 1 });
	const row = (await questions()).find((q) => q.kind === "google_update" && q.status === "open");
	expect.assert(row);
	const { hash, etag } = reviewPayload(row, "google_update");
	await answerReviewItem(
		ctx,
		row.id,
		{ action: "google_update", decision: "take_google", hash, etag },
		"owner",
	);
	const before = (await saved()).organizations;
	expect(before.carried).toEqual({ 0: googleJob });
	const source = await add(person(meiching, { identities: [north(dept)] }));
	await mergePeople(ctx, keeper, source, "owner");
	await undoMergePeople(ctx, source, "owner");
	await erase(source);
	expect((await saved()).organizations).toEqual(before);
	expect(await questions()).toContainEqual({
		...row,
		status: "resolved",
		resolution_json: expect.any(String),
		resolved_at: expect.any(String),
	});
	await sendUpdate(name, { organizations: [{ ...localJob, department: "" }] });
});

import { expect, it } from "vitest";
import { googleFixture } from "../../../test/helpers/google.ts";
import { contact, person } from "../../../test/helpers/people.ts";
import type { ContactEdit } from "../../shared/edit.ts";
import { editFromDetail } from "../../shared/edit.ts";
import { deletePerson } from "../domain/lifecycle.ts";
import { mergePeople, undoMergePeople } from "../domain/merge.ts";
import { getPerson, savePerson } from "../domain/people.ts";
import { reviewPayload } from "../domain/review.ts";
import { answerReviewItem } from "../domain/review-actions.ts";
import { googleStatus, googleWorker, queueReceive, queueSend } from "./jobs.ts";

const fixture = googleFixture();
const original = "+886912111222";
const other = "+886911555666";
const third = "+886955000111";
const mobile = (value: string) => ({ type: "Mobile", value });
const keeperNote = "Met David at Computex 2026.";
const sourceNote = "Meiching prefers LINE and has a private clinic visit on Fridays.";

async function sync(direction: "send" | "receive") {
	const { ctx } = fixture();
	const { id } = await (direction === "send" ? queueSend : queueReceive)(ctx);
	await googleWorker(ctx).idle();
	const { last, lastReceive } = await googleStatus(ctx);
	const result = direction === "send" ? last : lastReceive;
	expect(result).toMatchObject({ jobId: id, error: null, failed: 0 });
	return result;
}

function link(id: string) {
	return fixture()
		.ctx.db.selectFrom("google_link")
		.selectAll()
		.where("person_id", "=", id)
		.executeTakeFirstOrThrow();
}

async function openQuestions() {
	return fixture()
		.ctx.db.selectFrom("review_item")
		.selectAll()
		.where("kind", "in", ["google_conflict", "google_update"])
		.where("status", "=", "open")
		.execute();
}

async function question(kind: "google_conflict" | "google_update") {
	const row = await fixture()
		.ctx.db.selectFrom("review_item")
		.selectAll()
		.where("kind", "=", kind)
		.where("status", "=", "open")
		.executeTakeFirstOrThrow();
	const payload = reviewPayload(row, kind);
	const { hash, etag } = payload;
	return { id: row.id, payload, hash, etag };
}

async function addWith(latin: string, contacts: ContactEdit[], note = "") {
	const edit = person({ latin }, { note, contacts });
	return (await savePerson(fixture().ctx, null, { edit, baseUpdatedAt: null }, "owner")).id;
}
const add = (latin: string, phones: string[] = [], note = "") =>
	addWith(
		latin,
		phones.map((value) => contact("mobile", value)),
		note,
	);

async function answer(kind: "google_conflict" | "google_update", keepMine = false) {
	const { id, hash, etag } = await question(kind);
	await answerReviewItem(
		fixture().ctx,
		id,
		kind === "google_conflict"
			? { action: kind, decision: keepMine ? "send_mine" : "take_google", hash, etag }
			: { action: kind, decision: keepMine ? "keep_mine" : "take_google", hash, etag },
		"owner",
	);
}

async function editKeeper(id: string, change: (edit: ReturnType<typeof editFromDetail>) => void) {
	const { ctx } = fixture();
	const detail = await getPerson(ctx.db, id);
	const edit = editFromDetail(detail);
	change(edit);
	await savePerson(ctx, id, { edit, baseUpdatedAt: detail.updatedAt }, "owner");
}

async function reviewText() {
	return JSON.stringify(await fixture().ctx.db.selectFrom("review_item").selectAll().execute());
}

async function localPhones(id: string) {
	return (await getPerson(fixture().ctx.db, id)).contacts.map((row) =>
		[row.kind, row.label, row.value].join(" ").trim(),
	);
}

async function mergedPhones(includeThird = false) {
	const { ctx, control, connect } = fixture();
	await connect();
	const keeper = await add("David Wang", [original]);
	expect(await sync("send")).toMatchObject({ created: 1 });
	const name = (await link(keeper)).resource_name;
	const source = await add("Meiching Lin", includeThird ? [other, third] : [other]);
	await mergePeople(ctx, keeper, source, "owner");
	expect(await sync("send")).toMatchObject({ updated: 1 });
	const phones = () => control.google.contacts.get(name)?.phoneNumbers;
	if (includeThird) expect(phones()).toEqual([mobile(original), mobile(other), mobile(third)]);
	else expect(phones()).toEqual([mobile(original), mobile(other)]);
	const receive = async (phoneNumbers: { type: string; value: string }[]) => {
		control.google.edit(name, { phoneNumbers });
		expect(await sync("receive")).toMatchObject({ changed: 1 });
	};
	return { ctx, keeper, source, phones, receive };
}
const relabelled = { type: "Work", value: other };

it("R21-G2-control: with Meiching deleted after the Take, Google's new label is applied", async () => {
	const { ctx, keeper, source, phones, receive } = await mergedPhones();
	await undoMergePeople(ctx, source, "owner");
	await editKeeper(keeper, (edit) => {
		edit.contacts.push(contact("mobile", other));
	});
	await receive([mobile(original), relabelled]);
	await answer("google_update");
	await deletePerson(ctx, source, { deleteCards: true }, "owner");
	expect(await localPhones(keeper)).toEqual([`mobile  ${original}`, `mobile Work ${other}`]);
	expect(await sync("send")).toMatchObject({ conflicts: 0 });
	expect(phones()).toEqual([mobile(original), relabelled]);
});

async function mergedNotes(note = sourceNote) {
	const { ctx, control, connect } = fixture();
	await connect();
	const keeper = await add("David Wang", [original], keeperNote);
	expect(await sync("send")).toMatchObject({ created: 1 });
	const name = (await link(keeper)).resource_name;
	const source = await add("Meiching Lin", [other], note);
	await mergePeople(ctx, keeper, source, "owner");
	expect(await sync("send")).toMatchObject({ updated: 1 });
	const biography = () => {
		const rows = control.google.contacts.get(name)?.biographies as { value?: string }[] | undefined;
		return String(rows?.[0]?.value ?? "");
	};
	await undoMergePeople(ctx, source, "owner");
	const editNote = (value: string) =>
		control.google.edit(name, { biographies: [{ value, contentType: "TEXT_PLAIN" }] });
	return { ctx, keeper, source, biography, editNote };
}

async function noteQuestions(takes: number) {
	const { ctx, keeper, source, biography, editNote } = await mergedNotes();
	for (let i = 0; i <= takes; i++) {
		editNote(`${biography()}\n\nCalled ${i}.`);
		expect(await sync("receive")).toMatchObject({ changed: 1 });
		if (i < takes) await answer("google_conflict");
	}
	expect(await reviewText()).toContain(sourceNote);
	return { ctx, keeper, source };
}

// R21-G3. Deletion while a note question is still open (after zero or one Take).
it.each([0, 1])(
	"R21-G3: deleting Meiching while a note question is open erases her paragraph from Review and the agreement (earlier Takes: %i)",
	async (takes) => {
		const { ctx, keeper, source } = await noteQuestions(takes);
		await deletePerson(ctx, source, { deleteCards: true }, "owner");
		expect
			.soft({
				review: (await reviewText()).includes(sourceNote),
				agreement: (await link(keeper)).baseline_json.includes(sourceNote),
			})
			.toEqual({ review: false, agreement: false });
		const open = await openQuestions();
		if (open.length) {
			await answer(open[0]?.kind as "google_conflict");
			expect
				.soft((await link(keeper)).baseline_json.includes(sourceNote), "after answering")
				.toBe(false);
			expect.soft((await reviewText()).includes(sourceNote), "Review after answering").toBe(false);
		}
	},
);

// R21-G4. Third person: Evan and Meiching merged into David and sent. Both undone,
// Meiching merged again (her number is David's again), then Evan deleted. Evan's
// hidden row sits before Meiching's returned slot.

async function editedNote() {
	const setup = await mergedNotes();
	const edited = setup.biography().replace("Fridays", "Thursdays");
	setup.editNote(edited);
	return { ...setup, edited };
}

it("receiving the same edited note after deletion leaves the keeper's note alone", async () => {
	const { ctx, keeper, source, biography, edited } = await editedNote();
	expect(await sync("receive")).toMatchObject({ changed: 1 });
	await answer("google_conflict");
	await deletePerson(ctx, source, { deleteCards: true }, "owner");
	// Make Google report this contact again with a later update time.
	const { resource_name } = await link(keeper);
	fixture().control.google.edit(resource_name, { phoneNumbers: [mobile(original), mobile(other)] });
	expect(await sync("receive")).toMatchObject({ changed: 0 });
	expect(await openQuestions()).toEqual([]);
	expect((await getPerson(ctx.db, keeper)).note).toBe(keeperNote);
	expect(biography()).toBe(edited);
	expect((await link(keeper)).baseline_json).not.toContain("private clinic visit");
});

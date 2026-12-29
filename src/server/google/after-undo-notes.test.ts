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
import { readBaseline } from "./mapping.ts";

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

const conflicts = (result: unknown) => (result as { conflicts?: number } | null)?.conflicts;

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

it("R21-G2: a number added back by hand before Meiching is deleted takes Google's new label", async () => {
	const { ctx, keeper, source, phones, receive } = await mergedPhones();
	await undoMergePeople(ctx, source, "owner");
	await editKeeper(keeper, (edit) => {
		edit.contacts.push(contact("mobile", other));
	});
	await deletePerson(ctx, source, { deleteCards: true }, "owner");
	const saved = readBaseline((await link(keeper)).baseline_json);
	expect(saved.phoneNumbers).toMatchObject({
		google: [mobile(original), mobile(other)],
		contactIds: (await getPerson(ctx.db, keeper)).contacts.map((row) => row.id),
		returned: [],
	});
	expect(saved.phoneNumbers).not.toHaveProperty("redacted");
	await receive([mobile(original), relabelled]);
	const asked = await openQuestions();
	const kind = asked[0]?.kind as "google_conflict" | "google_update" | undefined;
	if (kind) await answer(kind);
	const local = await localPhones(keeper);
	const send = await sync("send");
	expect
		.soft({ asked: asked.map((row) => row.kind), local, send: conflicts(send), google: phones() })
		.toEqual({
			asked: [expect.any(String)],
			local: [`mobile  ${original}`, `mobile Work ${other}`],
			send: 0,
			google: [mobile(original), relabelled],
		});
});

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
it("R21-G4: after Evan's deletion, the next send keeps Meiching's number merged again and removes Evan's", async () => {
	const { ctx, control, connect } = fixture();
	await connect();
	const keeper = await add("David Wang", [original]);
	expect(await sync("send")).toMatchObject({ created: 1 });
	const name = (await link(keeper)).resource_name;
	const evan = await add("Evan Chen", [third]);
	const source = await add("Meiching Lin", [other]);
	await mergePeople(ctx, keeper, evan, "owner");
	await mergePeople(ctx, keeper, source, "owner");
	expect(await sync("send")).toMatchObject({ updated: 1 });
	const phones = () => control.google.contacts.get(name)?.phoneNumbers;
	expect(phones()).toEqual([mobile(original), mobile(third), mobile(other)]);
	await undoMergePeople(ctx, source, "owner");
	await undoMergePeople(ctx, evan, "owner");
	await mergePeople(ctx, keeper, source, "owner");
	await deletePerson(ctx, evan, { deleteCards: true }, "owner");
	expect
		.soft((await link(keeper)).baseline_json, "agreement after Evan's deletion")
		.not.toContain(third);
	const send = await sync("send");
	expect.soft({ conflicts: conflicts(send), google: phones() }).toEqual({
		conflicts: 0,
		google: [mobile(original), mobile(other)],
	});
	expect.soft(await reviewText(), "Review").not.toContain(third);
});

async function editedNote() {
	const setup = await mergedNotes();
	const edited = setup.biography().replace("Fridays", "Thursdays");
	setup.editNote(edited);
	return { ...setup, edited };
}

it("R21-G6: after a one-word Google edit inside Meiching's paragraph, deleting her erases the rest of it", async () => {
	const { ctx, keeper, source, biography } = await editedNote();
	expect(await sync("receive")).toMatchObject({ changed: 1 });
	await answer("google_conflict");
	await deletePerson(ctx, source, { deleteCards: true }, "owner");
	const remainder = "private clinic visit";
	expect
		.soft({
			agreement: (await link(keeper)).baseline_json.includes(remainder),
			review: (await reviewText()).includes(remainder),
		})
		.toEqual({ agreement: false, review: false });
	expect(await sync("send")).toMatchObject({ updated: 1, conflicts: 0 });
	expect(biography()).toBe(keeperNote);
	expect
		.soft(
			{
				agreement: (await link(keeper)).baseline_json.includes(remainder),
				review: (await reviewText()).includes(remainder),
			},
			"after the next send",
		)
		.toEqual({ agreement: false, review: false });
});

it("withholds a taken note edited from Meiching's note that has no words", async () => {
	const symbols = "☎️ ✉️ ★★★";
	const { ctx, keeper, source, biography, editNote } = await mergedNotes(symbols);
	expect(biography()).toContain(symbols);
	editNote(biography().replace("★★★", "★★"));
	expect(await sync("receive")).toMatchObject({ changed: 1 });
	await answer("google_conflict");
	expect((await link(keeper)).baseline_json).toContain("★★");
	await deletePerson(ctx, source, { deleteCards: true }, "owner");
	const saved = (await link(keeper)).baseline_json;
	expect(readBaseline(saved).biographies).toMatchObject({
		google: [{}],
		redacted: { 0: { managed: true } },
	});
	expect(saved).not.toContain("★★");
	expect(saved).not.toContain("✉️");
});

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

it("taking a note first received after deletion keeps the edited text out of the agreement", async () => {
	const { ctx, keeper, source, biography, edited } = await editedNote();
	await deletePerson(ctx, source, { deleteCards: true }, "owner");
	expect(await sync("receive")).toMatchObject({ changed: 1 });
	const { payload } = await question("google_conflict");
	expect(payload.received?.manual).toContain("notes");
	expect(payload.received?.after.notes).toMatchObject({ added: [{ value: "…" }] });
	expect(await reviewText()).not.toContain("private clinic visit");
	await answer("google_conflict");
	expect(biography()).toBe(edited);
	expect.soft((await link(keeper)).baseline_json).not.toContain("private clinic visit");
	expect(await sync("send")).toMatchObject({ updated: 1, conflicts: 0 });
	expect(biography()).toBe(keeperNote);
	expect((await link(keeper)).baseline_json).not.toContain("private clinic visit");
});

it.each([other, "0911-555-666"])(
	"takes the keeper's relabel when Google drops a hidden copy and changes Desk %s to Work",
	async (value) => {
		const { ctx, keeper, source, phones, receive } = await mergedPhones();
		await undoMergePeople(ctx, source, "owner");
		await receive([{ type: "Desk", value }, mobile(other)]);
		await answer("google_conflict");
		await deletePerson(ctx, source, { deleteCards: true }, "owner");
		expect(readBaseline((await link(keeper)).baseline_json).phoneNumbers).toMatchObject({
			google: [{ type: "Desk", value }, {}],
			redacted: { 1: { managed: true } },
		});
		await receive([relabelled]);
		await answer("google_conflict");
		expect
			.soft((await getPerson(ctx.db, keeper)).contacts)
			.toMatchObject([{ label: "Work", value: other }]);
		expect(await sync("send")).toMatchObject({ conflicts: 0 });
		expect(phones()).toEqual([relabelled]);
	},
);

it("clears the edited paragraph from earlier comparisons after a second Take", async () => {
	const { ctx, keeper, source, editNote } = await editedNote();
	expect(await sync("receive")).toMatchObject({ changed: 1 });
	await answer("google_conflict");
	editNote("Met again.");
	expect(await sync("receive")).toMatchObject({ changed: 1 });
	await answer("google_conflict");
	await deletePerson(ctx, source, { deleteCards: true }, "owner");
	expect(await reviewText()).not.toContain("private clinic visit");
	expect(readBaseline((await link(keeper)).baseline_json).biographies).toMatchObject({
		google: [{ value: "Met again." }],
		resend: [{ value: "Met again." }],
	});
});

it("renewing a hidden label leaves the other number's marker unchanged after a reorder", async () => {
	const { ctx, keeper, source, receive, phones } = await mergedPhones(true);
	await undoMergePeople(ctx, source, "owner");
	await deletePerson(ctx, source, { deleteCards: true }, "owner");
	const markers = async () => {
		const { phoneNumbers } = readBaseline((await link(keeper)).baseline_json);
		return (phoneNumbers as { redacted: Record<string, { digest: string }> }).redacted;
	};
	const before = await markers();
	await receive([mobile(third), mobile(original), relabelled]);
	await answer("google_conflict");
	const after = await markers();
	expect(before).toMatchObject({ 1: { managed: true }, 2: { managed: true } });
	expect(after[0]).toEqual(before[2]);
	expect(after[2]?.digest).not.toBe(before[1]?.digest);
	expect(await sync("send")).toMatchObject({ updated: 1, conflicts: 0 });
	expect(phones()).toEqual([mobile(original)]);
});

it("reclaims a number added by hand after taking a change to the keeper's other number", async () => {
	const { ctx, keeper, source, receive, phones } = await mergedPhones();
	await undoMergePeople(ctx, source, "owner");
	await receive([mobile(third), mobile(other)]);
	await answer("google_conflict");
	await editKeeper(keeper, (edit) => {
		edit.contacts.push(contact("mobile", other));
	});
	await deletePerson(ctx, source, { deleteCards: true }, "owner");
	await receive([mobile(third), relabelled]);
	await answer("google_update");
	expect(await localPhones(keeper)).toContain(`mobile Work ${other}`);
	expect(await sync("send")).toMatchObject({ conflicts: 0 });
	expect(phones()).toEqual([mobile(third), relabelled]);
});

it("keeps a hidden number and a pending removal in separate slots across a Take", async () => {
	const { ctx, keeper, source, receive, phones } = await mergedPhones();
	const evan = await add("Evan Chen", [third]);
	await mergePeople(ctx, keeper, evan, "owner");
	expect(await sync("send")).toMatchObject({ updated: 1 });
	await undoMergePeople(ctx, evan, "owner");
	await undoMergePeople(ctx, source, "owner");
	await deletePerson(ctx, source, { deleteCards: true }, "owner");
	const desk = { type: "Desk", value: original };
	await receive([mobile(third), desk, mobile(other)]);
	await answer("google_conflict");
	const saved = (await link(keeper)).baseline_json;
	expect(saved).not.toContain(other);
	expect(readBaseline(saved).phoneNumbers).toMatchObject({
		google: [mobile(third), desk, {}],
		removals: { 0: { contactId: expect.any(String) } },
		redacted: { 2: { managed: true } },
	});
	expect(await sync("send")).toMatchObject({ conflicts: 0, updated: 1 });
	expect(phones()).toEqual([desk]);
});

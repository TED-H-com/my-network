import { expect, it } from "vitest";
import { googleFixture } from "../../../test/helpers/google.ts";
import { contact, person } from "../../../test/helpers/people.ts";
import { editFromDetail } from "../../shared/edit.ts";
import { deletePerson } from "../domain/lifecycle.ts";
import { mergePeople, undoMergePeople } from "../domain/merge.ts";
import { getPerson, savePerson } from "../domain/people.ts";
import { reviewPayload } from "../domain/review.ts";
import { answerReviewItem } from "../domain/review-actions.ts";
import { googleStatus, googleWorker, queueReceive, queueSend } from "./jobs.ts";
import { readAgreement, readBaseline } from "./mapping.ts";

const fixture = googleFixture();
const original = "+886912111222";
const other = "+886911555666";
const third = "+886955000111";
const replacement = "+886933777888";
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

async function add(latin: string, phones: string[] = [], note = "") {
	const edit = person(
		{ latin },
		{ note, contacts: phones.map((value) => contact("mobile", value)) },
	);
	return (await savePerson(fixture().ctx, null, { edit, baseUpdatedAt: null }, "owner")).id;
}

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

async function phoneAgreement(id: string) {
	return readAgreement("phoneNumbers", readBaseline((await link(id)).baseline_json).phoneNumbers);
}

async function reviewText() {
	return JSON.stringify(await fixture().ctx.db.selectFrom("review_item").selectAll().execute());
}

async function notes(edited: boolean, followUp?: "send" | "take" | "replace") {
	const { ctx, control, connect } = fixture();
	await connect();
	const keeper = await add("David Wang", [original], keeperNote);
	expect(await sync("send")).toMatchObject({ created: 1 });
	const name = (await link(keeper)).resource_name;
	const source = await add("Meiching Lin", [other], sourceNote);
	await mergePeople(ctx, keeper, source, "owner");
	expect(await sync("send")).toMatchObject({ updated: 1 });
	const biography = () => {
		const rows = control.google.contacts.get(name)?.biographies as { value?: string }[] | undefined;
		return String(rows?.[0]?.value ?? "");
	};
	expect(biography()).toContain(sourceNote);
	await undoMergePeople(ctx, source, "owner");
	expect((await getPerson(ctx.db, keeper)).note).toBe(keeperNote);
	if (edited) {
		control.google.edit(name, {
			biographies: [{ value: `${biography()}\n\nCalled on Friday.`, contentType: "TEXT_PLAIN" }],
		});
		expect(await sync("receive")).toMatchObject({ changed: 1 });
		const { payload } = await question("google_conflict");
		expect(payload.received?.manual).toContain("notes");
		await answer("google_conflict");
		expect((await link(keeper)).baseline_json).toContain(sourceNote);
	}
	if (followUp === "send") {
		await editKeeper(keeper, (edit) => {
			edit.note = sourceNote;
		});
		expect(await sync("send")).toMatchObject({ updated: 1, conflicts: 0 });
		expect(biography()).toBe(sourceNote);
	}
	if (followUp === "take" || followUp === "replace") {
		const value = followUp === "take" ? `Met again.\n\n${biography()}` : "Met again.";
		control.google.edit(name, {
			biographies: [{ value, contentType: "TEXT_PLAIN" }],
		});
		expect(await sync("receive")).toMatchObject({ changed: 1 });
		await answer("google_conflict");
	}
	await deletePerson(ctx, source, { deleteCards: true }, "owner");
	return { keeper, biography };
}

it.each([true, false])(
	"erases the merged paragraph after undo (took an edited Google note: %s)",
	async (edited) => {
		const { keeper } = await notes(edited);
		const saved = (await link(keeper)).baseline_json;
		expect.soft(readBaseline(saved).biographies).toMatchObject({
			google: [{}],
			redacted: { 0: { managed: true } },
		});
		expect.soft(saved).not.toContain(sourceNote);
		expect.soft(await reviewText()).not.toContain(sourceNote);
	},
);

it("replaces the erased combined note on the next send", async () => {
	const { keeper, biography } = await notes(true);
	expect(await sync("send")).toMatchObject({ updated: 1, conflicts: 0 });
	expect(biography()).toBe(keeperNote);
	expect((await link(keeper)).baseline_json).not.toContain(sourceNote);
});

it("erases the combined note from the agreement and Review after a second Take", async () => {
	const { keeper } = await notes(true, "take");
	expect((await link(keeper)).baseline_json).not.toContain(sourceNote);
	expect(await reviewText()).not.toContain(sourceNote);
});

it("erases the previous merged note in Review but keeps Google's unrelated replacement", async () => {
	const { keeper } = await notes(true, "replace");
	expect(readBaseline((await link(keeper)).baseline_json).biographies).toMatchObject({
		google: [{ value: "Met again." }],
		resend: [{ value: "Met again." }],
	});
	expect(await reviewText()).not.toContain(sourceNote);
});

it("preserves the keeper's own note sent after undo even when it repeats the merged paragraph", async () => {
	const { keeper } = await notes(true, "send");
	const saved = readBaseline((await link(keeper)).baseline_json);
	expect(saved.biographies).toMatchObject({
		mine: [{ value: sourceNote }],
		google: [{ value: sourceNote }],
	});
});

async function shifted(eraseThird: boolean, keepMine = false) {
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
	if (eraseThird) {
		await deletePerson(ctx, evan, { deleteCards: true }, "owner");
		expect((await link(keeper)).baseline_json).not.toContain(third);
	}
	control.google.edit(name, { phoneNumbers: [mobile(replacement), mobile(other)] });
	expect(await sync("receive")).toMatchObject({ changed: 1 });
	const { payload } = await question("google_conflict");
	expect(JSON.stringify(payload.mine)).not.toContain(other);
	await answer("google_conflict", keepMine);
	const taken = await phoneAgreement(keeper);
	await deletePerson(ctx, source, { deleteCards: true }, "owner");
	return { keeper, phones, taken };
}

it.each([true, false])(
	"erases a later returned number after taking a replacement (earlier slot hidden: %s)",
	async (eraseThird) => {
		const { keeper, taken } = await shifted(eraseThird);
		// Taking the replacement must leave the other number pending removal.
		expect.soft(taken?.resend, "resend after the Take").toEqual([mobile(replacement)]);
		expect.soft(Object.keys(taken?.removals ?? {}), "removal slots after the Take").toEqual(["1"]);
		const after = await phoneAgreement(keeper);
		expect
			.soft({ google: after?.google, resend: after?.resend }, "keeper's phones after deletion")
			.toEqual({ google: [mobile(replacement), {}], resend: [mobile(replacement)] });
		expect.soft((await link(keeper)).baseline_json).not.toContain(other);
		expect.soft(await reviewText()).not.toContain(other);
	},
);

it("removes the shifted number on the next send", async () => {
	const { keeper, phones } = await shifted(true);
	expect(await sync("send")).toMatchObject({ updated: 1, conflicts: 0 });
	expect(phones()).toEqual([mobile(replacement)]);
	expect((await link(keeper)).baseline_json).not.toContain(other);
});

it("Keep mine removes the shifted number immediately and restores the keeper's number", async () => {
	const { keeper, phones, taken } = await shifted(true, true);
	expect(phones()).toEqual([mobile(original)]);
	expect(taken?.google).toEqual([mobile(original)]);
	expect((await link(keeper)).baseline_json).not.toContain(other);
	expect(await reviewText()).not.toContain(other);
});

async function mergedPhones() {
	const { ctx, control, connect } = fixture();
	await connect();
	const keeper = await add("David Wang", [original]);
	expect(await sync("send")).toMatchObject({ created: 1 });
	const name = (await link(keeper)).resource_name;
	const source = await add("Meiching Lin", [other]);
	await mergePeople(ctx, keeper, source, "owner");
	expect(await sync("send")).toMatchObject({ updated: 1 });
	const phones = () => control.google.contacts.get(name)?.phoneNumbers;
	expect(phones()).toEqual([mobile(original), mobile(other)]);
	const receive = async (phoneNumbers: ReturnType<typeof mobile>[]) => {
		control.google.edit(name, { phoneNumbers });
		expect(await sync("receive")).toMatchObject({ changed: 1 });
	};
	const takeReplacement = async () => {
		await receive([mobile(replacement), mobile(other)]);
		await answer("google_conflict");
		expect((await phoneAgreement(keeper))?.removals?.[1]).toBeDefined();
	};
	return { ctx, keeper, source, phones, receive, takeReplacement };
}

const relabelled = { type: "Work", value: other };
async function mergedAgain(change: "keeper" | "relabel", undone = true) {
	const { ctx, keeper, source, phones, receive } = await mergedPhones();
	if (undone) {
		await undoMergePeople(ctx, source, "owner");
		await mergePeople(ctx, keeper, source, "owner");
	}
	const local = async () =>
		(await getPerson(ctx.db, keeper)).contacts.map((row) =>
			[row.kind, row.label, row.value].join(" "),
		);
	const edited =
		change === "keeper" ? [mobile(replacement), mobile(other)] : [mobile(original), relabelled];
	await receive(edited);
	const asked = await question("google_update");
	await answer("google_update");
	const afterTake = await local();
	const send = await sync("send");
	return { asked, afterTake, send, phones: phones(), local: await local(), edited };
}

it("keeps the merged number when taking a replacement for the keeper after merging again", async () => {
	const { afterTake, send, phones, local } = await mergedAgain("keeper");
	expect.soft(afterTake.join("|")).toContain(other);
	expect.soft(send).toMatchObject({ conflicts: 0 });
	expect.soft(phones).toEqual([mobile(replacement), mobile(other)]);
	expect.soft(local.join("|")).toContain(other);
});

it.each([true, false])(
	"takes a Google relabel of a merged number (undone and merged again: %s)",
	async (undone) => {
		const { asked, afterTake, send, phones, local, edited } = await mergedAgain("relabel", undone);
		expect.soft(asked.payload.received?.manual, "fields left to edit by hand").toEqual([]);
		expect.soft(send).toMatchObject({ conflicts: 0 });
		expect.soft(phones, "Google after the next send").toContainEqual(edited[1]);
		expect.soft(afterTake).toContain(`mobile Work ${other}`);
		expect.soft(afterTake).toEqual(local);
		expect.soft(local.join("|")).toContain(other);
	},
);

it.each([
	{ manual: true, replaced: false },
	{ manual: true, replaced: true },
	{ manual: false, replaced: true },
])(
	"takes a relabel when the keeper owns the number again (added by hand: $manual, prior Take: $replaced)",
	async ({ manual, replaced }) => {
		const { ctx, keeper, source, phones, receive, takeReplacement } = await mergedPhones();
		await undoMergePeople(ctx, source, "owner");
		if (replaced) await takeReplacement();
		if (manual)
			await editKeeper(keeper, (edit) => {
				edit.contacts.push(contact("mobile", other));
			});
		else await mergePeople(ctx, keeper, source, "owner");
		const rows = [mobile(replaced ? replacement : original), relabelled];
		await receive(rows);
		const kind = manual ? "google_update" : "google_conflict";
		const { payload } = await question(kind);
		expect(payload.received?.manual).toEqual([]);
		await answer(kind);
		expect((await getPerson(ctx.db, keeper)).contacts).toContainEqual(
			expect.objectContaining({ value: other, label: "Work" }),
		);
		if (manual) await deletePerson(ctx, source, { deleteCards: true }, "owner");
		expect((await phoneAgreement(keeper))?.google).toEqual(rows);
		expect(await sync("send")).toMatchObject({ conflicts: 0 });
		expect(phones()).toEqual(rows);
	},
);

it("reserves the keeper's existing desk number when a separate returned copy is relabelled", async () => {
	const { ctx, keeper, source, phones, receive } = await mergedPhones();
	await undoMergePeople(ctx, source, "owner");
	const desk = { type: "Desk", value: other };
	await receive([desk, mobile(other)]);
	await answer("google_conflict");
	await receive([desk, relabelled]);
	await answer("google_update");
	await deletePerson(ctx, source, { deleteCards: true }, "owner");
	expect((await phoneAgreement(keeper))?.google).toEqual([desk, {}]);
	expect(await sync("send")).toMatchObject({ updated: 1, conflicts: 0 });
	expect(phones()).toEqual([desk]);
});

it.each([true, false])(
	"recognizes a hidden relabel on receive without adding it to the keeper (Keep mine: %s)",
	async (keepMine) => {
		const { ctx, keeper, source, phones, receive, takeReplacement } = await mergedPhones();
		await undoMergePeople(ctx, source, "owner");
		await takeReplacement();
		await receive([mobile(replacement), relabelled]);
		await question("google_update");
		await deletePerson(ctx, source, { deleteCards: true }, "owner");
		expect(await reviewText()).not.toContain(other);
		expect(await sync("receive")).toMatchObject({ changed: 1 });
		const { payload } = await question("google_conflict");
		expect(payload.received?.destinations).toEqual([]);
		expect(payload.received?.after.phones?.added).toBeUndefined();
		expect(payload.google.phones?.removed).toEqual([{ type: "Work", value: "…" }]);
		expect(await reviewText()).not.toContain(other);
		await answer("google_conflict", keepMine);
		expect((await getPerson(ctx.db, keeper)).contacts.map((row) => row.value)).toEqual([
			replacement,
		]);
		expect((await link(keeper)).baseline_json).not.toContain(other);
		if (!keepMine) {
			expect((await phoneAgreement(keeper))?.google).toEqual([mobile(replacement), {}]);
			expect(phones()).toEqual([mobile(replacement), relabelled]);
			expect(await sync("send")).toMatchObject({ updated: 1, conflicts: 0 });
		}
		expect(phones()).toEqual([mobile(replacement)]);
	},
);

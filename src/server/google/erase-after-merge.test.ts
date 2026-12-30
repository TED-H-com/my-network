import { randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { draft, draftIdentity, relationship } from "../../../test/helpers/drafts.ts";
import { googleLeaseFixture } from "../../../test/helpers/google-lease.ts";
import { renderTestCard } from "../../../test/helpers/images.ts";
import { contact, identity, person } from "../../../test/helpers/people.ts";
import { createTestRuntime } from "../../../test/helpers/runtime.ts";
import { editFromDetail, type PersonEdit } from "../../shared/edit.ts";
import { newId } from "../../shared/ids.ts";
import { restoreInstallationBackup, writeInstallationBackup } from "../domain/backup.ts";
import { createCard } from "../domain/cards.ts";
import { confirmCard, detachCard, resolveTitleHistory } from "../domain/confirm.ts";
import { archivePerson, deletePerson } from "../domain/lifecycle.ts";
import { mergePeople, undoMergePeople } from "../domain/merge.ts";
import { getPerson, savePerson } from "../domain/people.ts";
import { reviewPayload } from "../domain/review.ts";
import { answerReviewItem } from "../domain/review-actions.ts";
import { erasureIndex, linkErasure, selectWrites } from "./erasure.ts";
import { disconnectGoogle } from "./oauth.ts";

const { fixture, add, send, receive, link, questions, conflict } = googleLeaseFixture();
const dept = "Coastal Research";
const job = (latin = "") =>
	identity({ latin: "North" }, [{ latin: "Buyer" }], {
		isPrimary: true,
		department: { latin, local: "" },
	});
const changed = { name: "North", title: "Director", department: dept };

async function setup(
	mine: Partial<PersonEdit> = { identities: [job()] },
	theirs: Partial<PersonEdit> = { identities: [job(dept)] },
	cardNote?: string,
) {
	const { ctx, control } = fixture();
	const keeper = await add(person({ latin: "David Wang" }, mine));
	expect(await send()).toMatchObject({ created: 1 });
	const name = (await link(keeper)).resource_name;
	const source = await add(person({ latin: "Mei Chen" }, theirs));
	if (cardNote) {
		const card = await createCard(ctx, { front: await renderTestCard() });
		await confirmCard(
			ctx,
			card.id,
			{
				draft: draft({}, []),
				personId: source,
				isSelf: false,
				baseUpdatedAt: null,
				relationship: relationship({ note: cardNote }),
				faceIds: [],
			},
			"owner",
		);
	}
	await mergePeople(ctx, keeper, source, "owner");
	expect(await send()).toMatchObject({ updated: 1 });
	const saved = async () => JSON.parse((await link(keeper)).baseline_json);
	const erase = () => deletePerson(ctx, source, { deleteCards: true }, "owner");
	const undo = () => undoMergePeople(ctx, source, "owner");
	const remote = () => control.google.contacts.get(name);
	const change = async (fields: Record<string, unknown>) => {
		control.google.edit(name, fields);
		expect(await receive()).toMatchObject({ changed: 1 });
	};
	async function edit(change: (e: PersonEdit) => void) {
		const detail = await getPerson(ctx.db, keeper);
		const edit = editFromDetail(detail);
		change(edit);
		await savePerson(ctx, keeper, { edit, baseUpdatedAt: detail.updatedAt }, "owner");
	}
	return { keeper, source, name, saved, erase, undo, remote, change, edit };
}
async function decide(decision: "keep_google" | "take_google" = "take_google") {
	const { row, answer } = await conflict();
	await answerReviewItem(fixture().ctx, row.id, { ...answer, decision }, "owner");
}
async function openUpdate() {
	const row = (await questions()).find((q) => q.status === "open" && q.kind === "google_update");
	expect.assert(row);
	return row;
}
async function takeUpdate() {
	const row = await openUpdate();
	const { hash, etag } = reviewPayload(row, "google_update");
	await answerReviewItem(
		fixture().ctx,
		row.id,
		{ action: "google_update", decision: "take_google", hash, etag },
		"owner",
	);
}

it.each([true, false])(
	"sending preserves a note kept in Google after undo (deleted %s)",
	async (deleted) => {
		const p = await setup({ note: "Owner text" }, { contacts: [contact("wechat", "meihandle")] });
		await p.undo();
		const value = "Owner text\n\nwechat: meihandle2\nExtra meeting in Taipei";
		await p.change({ biographies: [{ value, contentType: "TEXT_PLAIN" }] });
		await decide("keep_google");
		expect((await p.saved()).biographies.resend).toBeUndefined();
		if (deleted) {
			await p.erase();
			expect(JSON.stringify(await p.saved())).not.toContain("meihandle");
		} else await archivePerson(fixture().ctx, p.source, "owner");
		expect(await send()).toMatchObject({ conflicts: 0 });
		expect(p.remote()?.biographies).toMatchObject([{ value }]);
	},
);

it.each([true, false])(
	"a later title edit updates the kept Google job without conflict (deleted %s)",
	async (deleted) => {
		const p = await setup();
		await p.undo();
		await p.change({ organizations: [changed] });
		await decide("keep_google");
		if (deleted) {
			await p.erase();
			expect(await p.saved()).toMatchObject({ reset: true });
			return;
		} else await archivePerson(fixture().ctx, p.source, "owner");
		expect(await send()).toMatchObject({ conflicts: 0 });
		expect(p.remote()?.organizations).toEqual([changed]);
		await p.edit((e) => {
			const t = e.identities[0]?.titles[0];
			expect.assert(t);
			t.title.latin = "Consultant";
		});
		expect(await send()).toMatchObject({ conflicts: 0 });
		expect(p.remote()?.organizations).toEqual([{ ...changed, title: "Consultant" }]);
	},
);

it.each([true, false])(
	"clearing the department preserves a title kept before undo (deleted %s)",
	async (deleted) => {
		const p = await setup();
		await p.edit((e) => {
			const t = e.identities[0]?.titles[0];
			expect.assert(t);
			t.title.latin = "Consultant";
		});
		await p.change({ organizations: [changed] });
		await decide("keep_google");
		await p.undo();
		if (deleted) {
			await p.erase();
			expect(await p.saved()).toMatchObject({ reset: true });
			return;
		} else await archivePerson(fixture().ctx, p.source, "owner");
		expect(await send()).toMatchObject({ conflicts: 0 });
		expect(p.remote()?.organizations).toEqual([{ ...changed, department: "" }]);
	},
);

it("a new backup omits the deleted card note and the answered job removal", async () => {
	const secret = "Meeting in Taipei at six";
	const p = await setup({ identities: [job()] }, { identities: [job(dept)] }, secret);
	await p.undo();
	await p.change({ organizations: [changed] });
	await decide();
	await p.change({ organizations: [] });
	const open = (await questions()).find((q) => q.status === "open");
	expect.assert(open);
	if (open.kind === "google_update") await takeUpdate();
	else await decide();
	await p.erase();
	const { runtime, ctx } = fixture();
	const path = join(runtime.dataDir, "after.zip");
	await writeInstallationBackup(ctx, createWriteStream(path));
	const copy = await createTestRuntime();
	try {
		const report = await restoreInstallationBackup(copy.ctx, path);
		expect(report.googleCredentialsCleared).toBe(true);
		const rows = await copy.ctx.db.selectFrom("review_item").selectAll().execute();
		const link = await copy.ctx.db.selectFrom("google_link").selectAll().executeTakeFirstOrThrow();
		expect.soft(link.baseline_json).not.toContain(secret);
		expect.soft(JSON.stringify(rows)).not.toContain(dept);
	} finally {
		await copy.dispose();
	}
});

async function askAboutExtraContact(mergedId: string) {
	const other = await add(person({ latin: "Taylor Clark" }));
	await send();
	await mergePeople(fixture().ctx, other, mergedId, "owner");
	await send();
	const row = (await questions()).find((q) => q.kind === "google_merged" && q.status === "open");
	expect.assert(row);
	expect(row.person_id).toBe(other);
	expect(reviewPayload(row, "google_merged").mergedId).toBe(mergedId);
	return row;
}

it("deletion uses the extra Google contact’s history to clear an existing merge question", async () => {
	const p = await setup();
	await p.undo();
	await p.change({ organizations: [changed] });
	await decide("keep_google");
	await archivePerson(fixture().ctx, p.source, "owner");
	const row = await askAboutExtraContact(p.keeper);
	expect(reviewPayload(row, "google_merged").google.organization?.entries).toContainEqual(changed);
	await p.erase();
	const remaining = await questions();
	expect(remaining.map((q) => q.id)).not.toContain(row.id);
	expect(JSON.stringify(remaining)).not.toContain(dept);
});

it("deletion clears a card note copied back to Google after the undo was sent", async () => {
	const note = "Meet at the Hsinchu laboratory";
	const p = await setup({ note: "Office hours" }, {}, note);
	expect(JSON.stringify(p.remote()?.biographies)).toContain(note);
	await p.undo();
	await archivePerson(fixture().ctx, p.source, "owner");
	expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
	expect(p.remote()?.biographies).toMatchObject([{ value: "Office hours" }]);
	// The agreement now postdates undo. Only the card ID in the merge record
	// connects the new text to the person being deleted.
	const value = `Reminder: ${note} next week`;
	await p.change({ biographies: [{ value, contentType: "TEXT_PLAIN" }] });
	expect((await openUpdate()).payload_json).toContain(note);
	await takeUpdate();
	expect(JSON.stringify((await p.saved()).biographies)).toContain(note);
	await p.erase();
	expect.soft(JSON.stringify(await p.saved())).not.toContain(note);
	expect(JSON.stringify(await questions())).not.toContain(note);
});

const phrase = "orchid delivery tomorrow";
const copiedNote = "Schedule orchid delivery tomorrow morning";
const bio = (...values: string[]) => ({
	biographies: values.map((value) => ({ value, contentType: "TEXT_PLAIN" })),
});

async function changeKey() {
	const { ctx, connect } = fixture();
	await disconnectGoogle(ctx);
	ctx.masterKey = randomBytes(32);
	await connect();
}

async function correctBeforeDeletion(p: Awaited<ReturnType<typeof setup>>) {
	await p.undo();
	await archivePerson(fixture().ctx, p.source, "owner");
	expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
}

it.each([false, true])(
	"deletion clears a copied phrase from Review and backup (answered %s)",
	async (answered) => {
		const p = await setup({ note: "Office hours" }, { note: copiedNote });
		await correctBeforeDeletion(p);
		await p.change(bio(`Reminder: ${phrase}`));
		expect((await openUpdate()).payload_json).toContain(phrase);
		if (answered) await takeUpdate();
		await p.erase();
		expect.soft(JSON.stringify(await questions())).not.toContain(phrase);
		expect.soft(JSON.stringify(await p.saved())).not.toContain(phrase);
		const { ctx, runtime } = fixture();
		const path = join(runtime.dataDir, "after.zip");
		await writeInstallationBackup(ctx, createWriteStream(path));
		const copy = await createTestRuntime();
		try {
			await restoreInstallationBackup(copy.ctx, path);
			for (const table of ["google_link", "review_item", "change_log", "person"] as const) {
				const rows = await copy.ctx.db.selectFrom(table).selectAll().execute();
				expect.soft(JSON.stringify(rows), table).not.toContain(phrase);
			}
		} finally {
			await copy.dispose();
		}
		expect(await receive()).toMatchObject({ changed: 0 });
	},
);

async function returnedLink(mine = "Office hours", number = "+886911555666") {
	const { ctx, control } = fixture();
	const note = copiedNote;
	const nickname = "MagentaSparrow";
	const mobile = (value: string) => ({ type: "Mobile", value });
	const own = mobile("+886912111222");
	const other = mobile(number);
	const source = await add(
		person({ latin: "Mei Chen" }, { note: mine, contacts: [contact("mobile", own.value)] }),
	);
	await send();
	const original = await link(source);
	const keeper = await add(
		person({ latin: "David Wang" }, { nickname, note, contacts: [contact("mobile", other.value)] }),
	);
	await mergePeople(ctx, keeper, source, "owner");
	expect(await send()).toMatchObject({ updated: 1 });
	expect((await link(keeper)).baseline_json).toContain(note);
	await undoMergePeople(ctx, source, "owner");
	const saved = async () => JSON.parse((await link(source)).baseline_json);
	expect((await saved()).linkId).toBe(JSON.parse(original.baseline_json).linkId);
	const erase = () => deletePerson(ctx, keeper, { deleteCards: true }, "owner");
	const remote = () => control.google.contacts.get(original.resource_name);
	return {
		source,
		keeper,
		saved,
		erase,
		remote,
		mine,
		note,
		nickname,
		own,
		other,
		name: original.resource_name,
	};
}

it.each([false, true])(
	"resets returned link and removes its Review history (answered %s)",
	async (answered) => {
		const p = await returnedLink();
		const replacement = { type: "Mobile", value: "+886933777888" };
		fixture().control.google.edit(p.name, { phoneNumbers: [p.other, replacement] });
		expect(await receive()).toMatchObject({ changed: 1 });
		expect((await conflict()).row.payload_json).toContain(p.other.value);
		if (answered) await decide();
		await p.erase();
		expect(JSON.stringify(await questions())).not.toContain(p.other.value);
		const saved = await p.saved();
		expect(JSON.stringify(saved)).not.toContain(p.other.value);
		expect(saved).toMatchObject({ reset: true });
	},
);

const actor = "owner";
const merge = (source: string, keeper: string) => mergePeople(fixture().ctx, keeper, source, actor);
const undo = (source: string) => undoMergePeople(fixture().ctx, source, actor);
const erase = (id: string) => deletePerson(fixture().ctx, id, { deleteCards: true }, actor);
const archive = (id: string) => archivePerson(fixture().ctx, id, actor);
const nickname = "MagentaSparrow";

async function edit(id: string, change: (edit: PersonEdit) => void) {
	const { ctx } = fixture();
	const current = await getPerson(ctx.db, id);
	const doc = editFromDetail(current);
	change(doc);
	await savePerson(ctx, id, { edit: doc, baseUpdatedAt: current.updatedAt }, actor);
}
async function inheritLink(
	other: Partial<PersonEdit>,
	mine: Partial<PersonEdit> = { note: "Office hours" },
) {
	const { ctx, control } = fixture();
	const a = await add(person({ latin: "Mei Chen" }, mine));
	await send();
	const name = (await link(a)).resource_name;
	const k = await add(person({ latin: "David Wang" }, other));
	await merge(a, k);
	const saved = async () => JSON.parse((await link(a)).baseline_json);
	const index = async () => linkErasure(ctx.masterKey, await saved());
	async function write() {
		expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
		return (await link(k)).baseline_json;
	}
	async function correct() {
		await undo(a);
		await archive(k);
		expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
	}
	async function incoming(fields: Record<string, unknown>) {
		control.google.edit(name, fields);
		expect(await receive()).toMatchObject({ changed: 1 });
		const row = (await questions()).find((r) => r.person_id === a && r.status === "open");
		expect.assert(row);
		return row.payload_json;
	}
	return { a, k, name, write, correct, incoming, saved, index };
}

it("a survivor's own earlier merge is still undoable", async () => {
	const { ctx } = fixture();
	const a = await add(person({ latin: "Mei Chen" }));
	await send();
	const third = await add(
		person({ latin: "Taylor Clark" }, { note: "Collect violet tickets today" }),
	);
	const rec = await merge(third, a);
	await send();
	const k = await add(person({ latin: "David Wang" }, { note: copiedNote }));
	await merge(a, k);
	await send();
	await undo(a);
	const log = () =>
		ctx.db
			.selectFrom("change_log")
			.selectAll()
			.where("group_id", "=", rec.mergeId)
			.orderBy("id")
			.execute();
	const before = await log();
	expect(before).toHaveLength(2);
	await erase(k);
	expect(await log()).toEqual(before);
	await undo(third);
	expect((await getPerson(ctx.db, third)).note).toBe("Collect violet tickets today");
});

it("a recreated Google link keeps an independent preview", async () => {
	const { ctx, control } = fixture();
	const p = await inheritLink({ nickname });
	await p.write();
	await undo(p.a);
	await archive(p.k);
	control.google.deleteContact(p.name);
	await send();
	const row = (await questions()).find((r) => r.kind === "google_deleted" && r.status === "open");
	expect.assert(row);
	await answerReviewItem(
		ctx,
		row.id,
		{ action: "google_deleted", decision: "recreate", resourceName: p.name },
		actor,
	);
	await send();
	const replacement = await link(p.a);
	expect(replacement.resource_name).not.toBe(p.name);
	control.google.edit(replacement.resource_name, { nicknames: [{ value: nickname }] });
	await receive();
	const preview = (await questions()).find(
		(r) => r.kind === "google_update" && r.status === "open",
	);
	expect(preview?.payload_json).toContain(nickname);
	await erase(p.k);
	expect(await questions()).toContainEqual(preview);
	expect((await link(p.a)).baseline_json).toEqual(replacement.baseline_json);
});

// Restore a pre-evidence baseline while retaining the original agreements.
async function legacyAgreement(
	id: string,
	pending?: { fields: string[]; language: string; written: string },
) {
	const saved = JSON.parse((await link(id)).baseline_json);
	delete saved.erased;
	if (pending) saved.mergedSend = pending;
	await fixture()
		.ctx.db.updateTable("google_link")
		.set({ baseline_json: JSON.stringify(saved) })
		.where("person_id", "=", id)
		.execute();
}

it("a legacy transfer exempts a personal note also owned as an independent field", async () => {
	const p = await setup({ nickname }, { note: nickname });
	await legacyAgreement(p.keeper);
	await p.undo();
	await p.erase();
	expect(linkErasure(fixture().ctx.masterKey, await p.saved())?.hidden(nickname) ?? false).toBe(
		false,
	);
});

it("charges merged writes and earlier deletions to the same value and phrase budgets", () => {
	const firstKey = randomBytes(32);
	const earlier = erasureIndex(firstKey, undefined);
	for (let i = 0; i < 4095; i++) earlier.add(String(i));
	earlier.addNote(Array.from({ length: 8193 }, (_, i) => `word${i}`).join(" "), "");
	const key = randomBytes(32);
	const owner = newId(),
		merge = newId();
	const write = erasureIndex(key, earlier.saved, undefined, undefined, {
		owner,
		merge,
		written: newId(),
	});
	write.add(nickname);
	write.addNote(copiedNote.split(" ").slice(0, 3).join(" "), "");
	const full = write.saved.secondary?.writes?.[0];
	expect(Object.keys(full?.values ?? {})).toHaveLength(2);
	expect(full?.notes).toHaveLength(1);
	const more = erasureIndex(key, write.saved, undefined, undefined, {
		owner,
		merge,
		written: newId(),
	});
	more.add("Another nickname");
	more.addNote("Another phrase here", "");
	const saved = JSON.parse(JSON.stringify(more.saved));
	expect(saved.secondary.writes).toMatchObject([{ values: null, notes: null }]);
	expect(saved.values).toEqual(earlier.saved.values);
	const selected = selectWrites(key, saved, new Set([owner]), new Set(["Mine"]), new Set());
	expect(selected?.filter.hidden("Unrelated")).toBe(true);
	expect(selected?.filter.hidden("Mine")).toBe(false);
	expect(selected?.saved.secondary).toMatchObject({ notes: null, values: null });
});

it("shows unrelated incoming notes under a different key while all writes are dormant", async () => {
	const p = await inheritLink({ nickname });
	await p.write();
	await p.correct();
	await changeKey();
	const value = "Outside appointment";
	expect(await p.incoming(bio(value))).toContain(value);
});

it("clears an earlier nickname from the middle keeper's question after a second handback", async () => {
	const p = await inheritLink({});
	const outer = await add(person({ latin: "Taylor Clark" }, { nickname }));
	await merge(p.k, outer);
	expect(await send()).toMatchObject({ updated: 1 });
	await edit(outer, (e) => {
		e.nickname = "CopperRaven";
	});
	expect(await send()).toMatchObject({ updated: 1 });
	await undo(p.k);
	fixture().control.google.edit(p.name, bio(`Call ${nickname} today`));
	await receive();
	const row = (await questions()).find((q) => q.status === "open" && q.person_id === p.k);
	expect.assert(row);
	expect(row.person_id).toBe(p.k);
	expect(row.payload_json).toContain(nickname);
	await undo(p.a);
	expect(JSON.stringify(await questions())).toContain(nickname);
	await erase(outer);
	expect(JSON.stringify(await questions())).not.toContain(nickname);
});

it("clears a released title comparison when its link holder is also deleted", async () => {
	const { ctx } = fixture();
	const p = await setup({ identities: [job(dept)] }, { nickname });
	const role = (await getPerson(ctx.db, p.keeper)).identities[0];
	expect.assert(role);
	const card = await createCard(ctx, { front: await renderTestCard() });
	await confirmCard(
		ctx,
		card.id,
		{
			draft: draft({}, [
				draftIdentity({ latin: "North" }, [{ latin: "Chair" }], {
					identityId: role.id,
					department: { local: "", latin: "Printed" },
				}),
			]),
			personId: p.keeper,
			isSelf: false,
			baseUpdatedAt: null,
			relationship: relationship({}),
			faceIds: [],
		},
		actor,
	);
	const row = (await questions()).find((q) => q.kind === "title_history");
	expect.assert(row);
	await resolveTitleHistory(ctx, row.id, "keep_all", actor);
	await detachCard(ctx, card.id, { removeAdded: false }, actor);
	const comparison = async () => (await questions()).find((q) => q.id === row.id);
	expect((await comparison())?.payload_json).toContain(dept);
	await erase(p.keeper);
	expect(JSON.parse((await comparison())?.payload_json ?? "{}")).toMatchObject({
		identityId: "",
		department: { stored: { latin: "" }, card: { latin: "Printed" } },
		notOnCard: [],
	});
});

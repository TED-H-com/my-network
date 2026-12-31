import { randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { draft, draftIdentity, relationship } from "../../../test/helpers/drafts.ts";
import { googleCredentials } from "../../../test/helpers/google.ts";
import { googleLeaseFixture } from "../../../test/helpers/google-lease.ts";
import { signedInApp } from "../../../test/helpers/http.ts";
import { renderTestCard } from "../../../test/helpers/images.ts";
import { contact, identity, person } from "../../../test/helpers/people.ts";
import { createTestRuntime } from "../../../test/helpers/runtime.ts";
import { editFromDetail, type PersonEdit } from "../../shared/edit.ts";
import { newId } from "../../shared/ids.ts";
import { restoreInstallationBackup, writeInstallationBackup } from "../domain/backup.ts";
import { createCard } from "../domain/cards.ts";
import { confirmCard, detachCard, resolveTitleHistory } from "../domain/confirm.ts";
import { archivePerson, deletePerson, restorePerson } from "../domain/lifecycle.ts";
import { mergePeople, undoMergePeople } from "../domain/merge.ts";
import { getPerson, savePerson } from "../domain/people.ts";
import { reviewPayload } from "../domain/review.ts";
import { answerReviewItem } from "../domain/review-actions.ts";
import { readSetting, writeSetting } from "../domain/settings.ts";
import { erasureIndex, linkErasure, selectWrites } from "./erasure.ts";
import { googleStatus, googleWorker, queueReceive, queueSend } from "./jobs.ts";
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
it.each([false, true])(
	"deletion clears a removed job from Review after Take (answered %s)",
	async (answered) => {
		const p = await setup();
		await p.undo();
		await p.change({ organizations: [changed] });
		await decide();
		await p.change({ organizations: [] });
		if (answered) await takeUpdate();
		expect(JSON.stringify(await questions())).toContain(dept);
		await p.erase();
		expect(JSON.stringify((await p.saved()).organizations)).not.toContain(dept);
		expect(JSON.stringify(await questions())).not.toContain(dept);
	},
);
it("a Google employer rename cannot hide the copied department from deletion", async () => {
	const p = await setup();
	await p.undo();
	await p.change({ organizations: [{ ...changed, title: "Buyer", name: "North Group" }] });
	await decide();
	await p.erase();
	expect.soft(JSON.stringify((await p.saved()).organizations)).not.toContain(dept);
	expect.soft(JSON.stringify(await questions())).not.toContain(dept);
	expect(await send()).toMatchObject({ conflicts: 0, updated: 1 });
	expect(p.remote()?.organizations).toEqual([{ name: "North", title: "Buyer", department: "" }]);
});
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
it("deletion recognizes a possessive account handle without its heading", async () => {
	const p = await setup({ note: "Owner text" }, { contacts: [contact("wechat", "meihandle")] });
	await p.undo();
	await p.change({
		biographies: [{ value: "Owner text\n\nmeihandle's new number", contentType: "TEXT_PLAIN" }],
	});
	await decide();
	await p.erase();
	expect.soft(JSON.stringify((await p.saved()).biographies)).not.toContain("meihandle");
	expect.soft(JSON.stringify(await questions())).not.toContain("meihandle");
});
it("taking a separate job keeps the erased department hidden and its correction pending", async () => {
	const p = await setup();
	await p.undo();
	await p.change({ organizations: [changed] });
	await decide();
	await p.erase();
	expect(JSON.stringify(await p.saved())).not.toContain(dept);
	await p.change({ organizations: [changed, { name: "West", title: "Partner" }] });
	await takeUpdate();
	expect.soft(JSON.stringify((await p.saved()).organizations)).not.toContain(dept);
	expect(await send()).toMatchObject({ conflicts: 0 });
	expect(p.remote()?.organizations).toEqual([
		{ name: "North", title: "Buyer", department: "" },
		{ name: "West", title: "Partner" },
	]);
});
it.each([true, false])(
	"a later title edit updates the kept Google job without conflict (deleted %s)",
	async (deleted) => {
		const p = await setup();
		await p.undo();
		await p.change({ organizations: [changed] });
		await decide("keep_google");
		if (deleted) {
			await p.erase();
			expect(JSON.stringify(await p.saved())).not.toContain(dept);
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
it("a correction survives restart and restore with the original master key", async () => {
	const p = await setup(undefined, { identities: [job(dept)], note: "明天寄出藍色樣本" });
	await p.undo();
	await p.change({ organizations: [changed] });
	await decide();
	await p.erase();
	const before = await p.saved();
	expect(JSON.stringify(before)).not.toContain(dept);
	expect(JSON.stringify(before)).not.toContain("藍色樣本");
	await fixture().runtime.reopen();
	expect(await p.saved()).toEqual(before);
	const { runtime, ctx, url } = fixture();
	const path = join(runtime.dataDir, "review.zip");
	await writeInstallationBackup(ctx, createWriteStream(path));
	const copy = await createTestRuntime(
		{
			MYNETWORK_TEST_GOOGLE_ORIGIN: url,
			MYNETWORK_PUBLIC_URL: runtime.config.publicUrl ?? undefined,
		},
		{ now: () => ctx.now() },
	);
	try {
		copy.ctx.masterKey = ctx.masterKey;
		await restoreInstallationBackup(copy.ctx, path);
		const row = await copy.ctx.db.selectFrom("google_link").selectAll().executeTakeFirstOrThrow();
		expect(JSON.parse(row.baseline_json)).toEqual(before);
		const filter = linkErasure(copy.ctx.masterKey, JSON.parse(row.baseline_json));
		expect(filter?.hidden("收到藍色樣本了", true)).toBe(true);
		expect(filter?.hidden("收到藍色信封了", true)).toBe(false);
		await queueSend(copy.ctx);
		await googleWorker(copy.ctx).idle();
		expect((await googleStatus(copy.ctx)).last).toMatchObject({
			updated: 1,
			failed: 0,
			conflicts: 0,
		});
		expect(p.remote()?.organizations).toEqual([{ name: "North", title: "Buyer", department: "" }]);
	} finally {
		await copy.dispose();
	}
});
it.each(["dates", "multiline", "remark"])(
	"deletion removes %s from an unreviewed note and the next send",
	async (kind) => {
		const secret = "2025-08-31";
		const past = identity({ latin: "North" }, [], { isCurrent: false });
		const source: Partial<PersonEdit> =
			kind === "dates"
				? { identities: [{ ...past, startDate: "2022-04-01", endDate: secret }] }
				: kind === "multiline"
					? { nextFollowupDate: "2027-10-10", nextFollowupNote: `Line one\n${secret}` }
					: { identities: [{ ...past, note: `Work until ${secret}` }] };
		const p = await setup({ identities: [past] }, source);
		expect(JSON.stringify(p.remote()?.biographies)).toContain(secret);
		await p.undo();
		await p.erase();
		const after = (await p.saved()).biographies;
		expect(JSON.stringify(await getPerson(fixture().ctx.db, p.keeper))).not.toContain(secret);
		expect.soft(JSON.stringify(after)).not.toContain(secret);
		expect(await send()).toMatchObject({ conflicts: 0 });
		expect(JSON.stringify(p.remote()?.biographies ?? [])).not.toContain(secret);
	},
);
it("sending preserves a kept Google nickname when undo leaves none", async () => {
	const merged = { value: "MeiLin" };
	const p = await setup({}, { nickname: merged.value });
	await p.undo();
	const nicknames = [merged, { value: "DW" }];
	await p.change({ nicknames });
	await decide("keep_google");
	await p.erase();
	expect.soft(JSON.stringify((await p.saved()).nicknames)).not.toContain(merged.value);
	expect(await send()).toMatchObject({ conflicts: 0 });
	expect(p.remote()?.nicknames).toEqual(nicknames);
});
it("both contributors’ account handles disappear after successive deletions", async () => {
	const p = await setup(
		{ identities: [job()] },
		{ identities: [job(dept)], contacts: [contact("wechat", "meichat")] },
	);
	const { ctx } = fixture();
	const second = await add(
		person({ latin: "Evan Wang" }, { contacts: [contact("line", "evanline")] }),
	);
	await mergePeople(ctx, p.keeper, second, "owner");
	expect(await send()).toMatchObject({ updated: 1 });
	await undoMergePeople(ctx, second, "owner");
	await p.undo();
	await p.change({
		biographies: [{ value: "wechat: meichat2\nline: evanline", contentType: "TEXT_PLAIN" }],
		organizations: [changed],
	});
	await decide();
	await deletePerson(ctx, second, { deleteCards: true }, "owner");
	await p.erase();
	expect(JSON.stringify([await p.saved(), await questions()])).not.toMatch(
		/meichat|evanline|Coastal Research/,
	);
	expect(await send()).toMatchObject({ conflicts: 0 });
	expect(JSON.stringify(p.remote())).not.toMatch(/meichat|evanline|Coastal Research/);
});
it("an unchanged card note disappears locally and on the next send", async () => {
	const secret = "Meeting in Taipei at six";
	const p = await setup({ note: "Owner note" }, {}, secret);
	expect(JSON.stringify(p.remote()?.biographies)).toContain(secret);
	await p.undo();
	await p.erase();
	const after = (await p.saved()).biographies;
	expect(JSON.stringify(await getPerson(fixture().ctx.db, p.keeper))).not.toContain(secret);
	expect.soft(JSON.stringify(after)).not.toContain(secret);
	expect(await send()).toMatchObject({ conflicts: 0 });
	expect(JSON.stringify(p.remote()?.biographies ?? [])).not.toContain(secret);
});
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
		if (deleted) await p.erase();
		else await archivePerson(fixture().ctx, p.source, "owner");
		expect(await send()).toMatchObject({ conflicts: 0 });
		expect(p.remote()?.organizations).toEqual([{ ...changed, department: "" }]);
	},
);
it("taking another job preserves a declined move without restoring the department", async () => {
	const p = await setup();
	await p.edit((e) => {
		for (const role of e.identities) role.isPrimary = false;
		e.identities.push(identity({ latin: "South" }, [{ latin: "VP" }], { isPrimary: true }));
	});
	fixture().control.google.edit(p.name, { organizations: [changed] });
	expect(await send()).toMatchObject({ conflicts: 1 });
	await decide("keep_google");
	await p.undo();
	await p.erase();
	expect(JSON.stringify(await p.saved())).not.toContain(dept);
	const organizations = [changed, { name: "West", title: "Partner" }];
	await p.change({ organizations });
	await decide();
	expect.soft(JSON.stringify((await p.saved()).organizations)).not.toContain(dept);
	expect(await send()).toMatchObject({ conflicts: 0 });
	expect(p.remote()?.organizations).toEqual(organizations);
});
it.each([true, false])(
	"deletion hides both contributors’ job columns in either order (department first %s)",
	async (first) => {
		const empty = { ...job(), titles: [] };
		const p = await setup({ identities: [empty] }, { identities: [{ ...job(dept), titles: [] }] });
		const { ctx } = fixture();
		const second = await add(person({ latin: "Evan Wang" }, { identities: [job()] }));
		await mergePeople(ctx, p.keeper, second, "owner");
		expect(await send()).toMatchObject({ updated: 1 });
		const combined = { name: "North", department: dept, title: "Buyer" };
		expect(p.remote()?.organizations).toEqual([combined]);
		await undoMergePeople(ctx, second, "owner");
		await p.undo();
		await p.change({ organizations: [{ ...combined, type: "work" }] });
		await decide();
		const eraseTitle = () => deletePerson(ctx, second, { deleteCards: true }, "owner");
		if (first) {
			await p.erase();
			await eraseTitle();
		} else {
			await eraseTitle();
			await p.erase();
		}
		expect
			.soft(JSON.stringify((await p.saved()).organizations))
			.not.toMatch(/Buyer|Coastal Research/);
		expect.soft(JSON.stringify(await questions())).not.toMatch(/Buyer|Coastal Research/);
		expect(await send()).toMatchObject({ conflicts: 0 });
		expect(p.remote()?.organizations).toEqual([
			{ name: "North", department: "", title: "", type: "work" },
		]);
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

it("a hidden taken note discards its former Google write revision", async () => {
	const p = await setup({ note: "Owner text" }, { note: "Private appointment" });
	await p.undo();
	await p.change({
		biographies: [{ value: "Private appointment on Friday", contentType: "TEXT_PLAIN" }],
	});
	await decide();
	expect((await p.saved()).biographies.googleNoteWritten).toEqual(expect.any(String));
	await p.erase();
	const { biographies } = await p.saved();
	expect(biographies).not.toHaveProperty("googleNoteWritten");
	expect(biographies.redacted[0].managed).toBe(true);
});

it("a legacy unpaired primary note still needs correction after a manual Take", async () => {
	const p = await setup({ note: "Owner text" }, { note: "Private appointment" });
	await p.change({
		biographies: [
			{ value: "Owner text\n\nPrivate appointment\n\nFriday", contentType: "TEXT_PLAIN" },
		],
	});
	await takeUpdate();
	const old = await p.saved();
	expect(old.biographies.resend).toHaveLength(1);
	delete old.biographies.googleNoteWritten;
	await fixture()
		.ctx.db.updateTable("google_link")
		.set({ baseline_json: JSON.stringify(old) })
		.where("person_id", "=", p.keeper)
		.execute();
	await p.undo();
	await p.erase();
	expect((await p.saved()).biographies.redacted[0].managed).toBe(true);
	expect(await send()).toMatchObject({ conflicts: 0, updated: 1 });
	expect(p.remote()?.biographies).toMatchObject([{ value: "Owner text" }]);
});

it("repeated sends and a later removal never expose the department kept in Google", async () => {
	const p = await setup();
	await p.undo();
	await p.change({ organizations: [changed] });
	await decide("keep_google");
	await p.erase();
	await p.edit((e) => {
		const t = e.identities[0]?.titles[0];
		expect.assert(t);
		t.title.latin = "Consultant";
	});
	expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
	expect(p.remote()?.organizations).toEqual([{ ...changed, title: "Consultant" }]);
	expect(JSON.stringify(await p.saved())).not.toContain(dept);
	await p.change({ organizations: [] });
	expect(JSON.stringify(await questions())).not.toContain(dept);
	await takeUpdate();
	expect(JSON.stringify([await p.saved(), await questions()])).not.toContain(dept);
});

it.each([false, true])(
	"a reappearing phone stays out of the keeper and Review (sent before deletion %s)",
	async (sentBefore) => {
		const value = "+886911555666";
		const p = await setup({}, { contacts: [contact("mobile", value)] });
		await p.undo();
		if (sentBefore) await archivePerson(fixture().ctx, p.source, "owner");
		else await p.erase();
		expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
		if (sentBefore) await p.erase();
		await p.change({ phoneNumbers: [{ type: "Desk", value }] });
		await takeUpdate();
		const db = fixture().ctx.db;
		expect((await getPerson(db, p.keeper)).contacts).toEqual([]);
		expect(
			JSON.stringify([
				await p.saved(),
				await questions(),
				await db.selectFrom("change_log").selectAll().execute(),
			]),
		).not.toContain(value);
	},
);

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

it("a second merge cannot put erased text in a question about the extra Google contact", async () => {
	const p = await setup();
	await p.undo();
	await p.change({ organizations: [changed] });
	await decide("keep_google");
	await p.erase();
	const row = await askAboutExtraContact(p.keeper);
	expect(JSON.stringify(await questions())).not.toContain(dept);
	expect(row.payload_json).toContain("North");
});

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

it("a phone re-entered by hand after deletion belongs to the keeper again", async () => {
	const value = "+886911555666";
	const p = await setup({}, { contacts: [contact("mobile", value)] });
	await p.undo();
	await p.erase();
	expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
	await p.edit((e) => e.contacts.push(contact("mobile", value)));
	expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
	await p.change({ phoneNumbers: [{ type: "Desk", value }] });
	await takeUpdate();
	expect((await getPerson(fixture().ctx.db, p.keeper)).contacts).toMatchObject([
		{ label: "Desk", value },
	]);
	expect((await p.saved()).phoneNumbers.google).toEqual([{ type: "Desk", value }]);
});

async function undoDeleteAndSend(mine?: Partial<PersonEdit>, theirs?: Partial<PersonEdit>) {
	const p = await setup(mine, theirs);
	await p.undo();
	await p.erase();
	expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
	return p;
}

it("masks a fullwidth copy of an erased department inside a later Google note", async () => {
	const p = await undoDeleteAndSend();
	const value = "Call ＣＯＡＳＴＡＬ ＲＥＳＥＡＲＣＨ on Monday";
	await p.change({ biographies: [{ value, contentType: "TEXT_PLAIN" }] });
	const row = await openUpdate();
	expect(reviewPayload(row, "google_update").received?.after.notes).toMatchObject({
		added: [{ value: "…" }],
	});
	expect(row.payload_json).not.toContain(value);
});

it("Review shows an unrelated note sharing a word and Take protects a copied phrase", async () => {
	const p = await undoDeleteAndSend(
		{ note: "Office hours" },
		{ note: "Schedule orchid delivery tomorrow morning" },
	);
	const unrelated = "New delivery instructions";
	await p.change({ biographies: [{ value: unrelated, contentType: "TEXT_PLAIN" }] });
	expect(reviewPayload(await openUpdate(), "google_update").received?.after.notes).toMatchObject({
		entries: [{ value: unrelated }],
	});
	await takeUpdate();
	expect((await p.saved()).biographies.google).toMatchObject([{ value: unrelated }]);
	expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
	const value = "Reminder: Orchid delivery\n tomorrow at noon";
	await p.change({ biographies: [{ value, contentType: "TEXT_PLAIN" }] });
	expect(reviewPayload(await openUpdate(), "google_update").received?.after.notes).toMatchObject({
		entries: [{ value: "…" }],
	});
	expect((await openUpdate()).payload_json).not.toContain("Orchid");
	await takeUpdate();
	const { biographies } = await p.saved();
	expect(JSON.stringify(biographies)).not.toContain("Orchid");
	expect(biographies).toMatchObject({
		google: [{}],
		redacted: { 0: { digest: expect.any(String) } },
	});
	expect(p.remote()?.biographies).toMatchObject([{ value }]);
	expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
	expect(p.remote()?.biographies).toMatchObject([{ value: "Office hours" }]);
});

it("recognizes a partial Chinese copy even when the undo was sent before deletion", async () => {
	const p = await setup({ note: "確認時間" }, { note: "明天寄出藍色樣本給倉庫" });
	await p.undo();
	await archivePerson(fixture().ctx, p.source, "owner");
	expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
	expect(JSON.stringify(await p.saved())).not.toContain("藍色樣本");
	await p.erase();
	await p.change({ biographies: [{ value: "已經收到藍色樣本了", contentType: "TEXT_PLAIN" }] });
	const row = await openUpdate();
	expect(reviewPayload(row, "google_update").received?.after.notes).toMatchObject({
		entries: [{ value: "…" }],
	});
	expect(row.payload_json).not.toContain("藍色樣本");
});

it("a different mobile number can still be taken after erasing a mobile row", async () => {
	const p = await undoDeleteAndSend({}, { contacts: [contact("mobile", "+886911555666")] });
	const phone = { type: "Mobile", value: "+886933777888" };
	await p.change({ phoneNumbers: [phone] });
	const { received } = reviewPayload(await openUpdate(), "google_update");
	expect(received?.after.phones?.added).toEqual([phone]);
	expect(received?.manual).not.toContain("phones");
	await takeUpdate();
	expect((await getPerson(fixture().ctx.db, p.keeper)).contacts).toMatchObject([
		{ kind: "mobile", value: phone.value },
	]);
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

it("a later Google note sharing only the keeper’s words stays visible", async () => {
	const p = await undoDeleteAndSend({ note: "Office hours" }, { note: "Orchid appointment" });
	const value = "Office closed tomorrow";
	await p.change({ biographies: [{ value, contentType: "TEXT_PLAIN" }] });
	const { received } = reviewPayload(await openUpdate(), "google_update");
	expect(received?.after.notes).toMatchObject({ entries: [{ value }] });
	await takeUpdate();
	expect((await p.saved()).biographies.google).toMatchObject([{ value }]);
});

const phrase = "orchid delivery tomorrow";
const copiedNote = "Schedule orchid delivery tomorrow morning";
const bio = (...values: string[]) => ({
	biographies: values.map((value) => ({ value, contentType: "TEXT_PLAIN" })),
});

it.each([
	[false, false],
	[true, false],
	[true, true],
])(
	"reconnecting under another key hides a deleted note (corrected %s, disconnected %s)",
	async (corrected, disconnected) => {
		const p = await setup({ note: "Office hours" }, { note: copiedNote });
		await p.undo();
		await p.erase();
		if (corrected) await send();
		const { runtime, ctx, url, control } = fixture();
		if (disconnected) await disconnectGoogle(ctx);
		const path = join(runtime.dataDir, "restore.zip");
		await writeInstallationBackup(ctx, createWriteStream(path));
		const copy = await createTestRuntime(
			{
				MYNETWORK_TEST_GOOGLE_ORIGIN: url,
				MYNETWORK_PUBLIC_URL: runtime.config.publicUrl ?? undefined,
			},
			{ now: () => ctx.now() },
		);
		try {
			const result = await restoreInstallationBackup(copy.ctx, path);
			expect(result.googleCredentialsCleared).toBe(true);
			const client = await signedInApp(copy);
			const start = await client.request("/api/google/start", {
				method: "POST",
				body: JSON.stringify(googleCredentials),
			});
			expect(start.status).toBe(200);
			const redirect = await client.request(((await start.json()) as { url: string }).url);
			const target = new URL(redirect.headers.get("location") ?? "");
			expect(target.origin).toBe(url);
			const approved = await fetch(target, { redirect: "manual" });
			const callback = new URL(approved.headers.get("location") ?? "");
			expect((await client.request(callback.pathname + callback.search)).status).toBe(302);
			control.google.edit(
				p.name,
				corrected ? bio(`Reminder: ${phrase}`) : { nicknames: [{ value: "Davie" }] },
			);
			await queueReceive(copy.ctx);
			await googleWorker(copy.ctx).idle();
			expect((await googleStatus(copy.ctx)).lastReceive).toMatchObject({ changed: 1, failed: 0 });
			const row = await copy.ctx.db
				.selectFrom("review_item")
				.selectAll()
				.where("status", "=", "open")
				.executeTakeFirstOrThrow();
			expect(row.payload_json).not.toContain(phrase);
			expect(row.payload_json).toContain("…");
			expect(row.payload_json).toContain("Office hours");
		} finally {
			await copy.dispose();
		}
	},
);

async function changeKey() {
	const { ctx, connect } = fixture();
	await disconnectGoogle(ctx);
	ctx.masterKey = randomBytes(32);
	await connect();
}

it.each(["take_google", "keep_mine"] as const)(
	"under another key %s keeps a hidden nickname out of local history",
	async (decision) => {
		const p = await undoDeleteAndSend({ note: "Office hours" }, { note: copiedNote });
		const original = (await p.saved()).erased;
		await changeKey();
		await p.edit((edit) => {
			edit.nickname = "Dave";
		});
		expect(await send()).toMatchObject({ updated: 1 });
		await p.change({ nicknames: [{ value: "Davie" }] });
		const row = await openUpdate();
		const { hash, etag, received } = reviewPayload(row, "google_update");
		expect(received).toMatchObject({
			before: { nickname: { entries: [{ value: "Dave" }] } },
			after: { nickname: { entries: [{ value: "…" }] } },
			manual: ["nickname"],
		});
		const { ctx } = fixture();
		await answerReviewItem(ctx, row.id, { action: "google_update", decision, hash, etag }, "owner");
		expect((await getPerson(ctx.db, p.keeper)).nickname).toBe("Dave");
		expect(p.remote()?.nicknames).toMatchObject([
			{ value: decision === "keep_mine" ? "Dave" : "Davie" },
		]);
		expect((await p.saved()).erased).toEqual(original);
		for (const table of ["google_link", "review_item", "change_log"] as const)
			expect(
				JSON.stringify(await ctx.db.selectFrom(table).selectAll().execute()),
				table,
			).not.toContain("Davie");

		// Reopen with the original key file after the answer advanced the agreement.
		await disconnectGoogle(ctx);
		await fixture().runtime.reopen();
		await fixture().connect();
		const restored = linkErasure(fixture().ctx.masterKey, await p.saved());
		expect(restored?.hidden(phrase, true)).toBe(true);
		expect(restored?.hidden("Davie")).toBe(false);
	},
);

it("under another key recreating a missing contact starts a link without old markers", async () => {
	const p = await undoDeleteAndSend({ note: "Office hours" }, { note: copiedNote });
	await changeKey();
	const { ctx, control } = fixture();
	expect(linkErasure(ctx.masterKey, await p.saved())?.hidden("Davie")).toBe(true);
	control.google.deleteContact(p.name);
	expect(await send()).toMatchObject({ conflicts: 1 });
	const row = (await questions()).find((q) => q.status === "open" && q.kind === "google_deleted");
	expect.assert(row);
	await answerReviewItem(
		ctx,
		row.id,
		{ action: "google_deleted", decision: "recreate", resourceName: p.name },
		"owner",
	);
	expect(await send()).toMatchObject({ created: 1 });
	const replacement = await link(p.keeper);
	expect(replacement.resource_name).not.toBe(p.name);
	expect(JSON.parse(replacement.baseline_json).erased).toBeUndefined();
	control.google.edit(replacement.resource_name, { nicknames: [{ value: "Davie" }] });
	await receive();
	expect((await openUpdate()).payload_json).toContain("Davie");
});

it("a later deletion under another key preserves both sets of markers", async () => {
	const p = await undoDeleteAndSend({ note: "Office hours" }, { note: copiedNote });
	const { ctx } = fixture();
	const firstKey = ctx.masterKey;
	const original = (await p.saved()).erased;
	await changeKey();
	const next = "Collect violet tickets today";
	const second = await add(person({ latin: "Taylor Chen" }, { note: next }));
	await mergePeople(ctx, p.keeper, second, "owner");
	expect(await send()).toMatchObject({ updated: 1 });
	await undoMergePeople(ctx, second, "owner");
	await deletePerson(ctx, second, { deleteCards: true }, "owner");
	const saved = await p.saved();
	expect(JSON.stringify(saved)).not.toMatch(/orchid|violet/);
	const { secondary, ...first } = saved.erased;
	expect(first).toEqual(original);
	expect(linkErasure(firstKey, { erased: first })?.hidden(phrase, true)).toBe(true);
	expect(
		linkErasure(ctx.masterKey, { erased: secondary })?.hidden("violet tickets today", true),
	).toBe(true);
	expect(linkErasure(ctx.masterKey, { erased: secondary })?.hidden(phrase, true)).toBe(false);
	for (const key of [firstKey, ctx.masterKey, randomBytes(32)]) {
		const filter = linkErasure(key, saved);
		expect(filter?.hidden(phrase, true)).toBe(true);
		expect(filter?.hidden("violet tickets today", true)).toBe(true);
	}
});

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
		if (!answered) {
			expect(await receive()).toMatchObject({ changed: 1 });
			expect((await openUpdate()).payload_json).not.toContain(phrase);
		}
	},
);

it("a moved employer stays protected after a corrective send", async () => {
	const name = "VermilionOcean";
	const p = await setup(
		{},
		{
			identities: [
				identity({ latin: name, local: "朱海" }, [{ latin: "Technician", local: "技師" }], {
					isPrimary: true,
				}),
			],
		},
	);
	expect(JSON.stringify(p.remote())).toContain(name);
	await correctBeforeDeletion(p);
	await p.erase();
	await p.change(bio(`Call ${name} tonight`));
	expect((await openUpdate()).payload_json).not.toContain(name);
	const filter = linkErasure(fixture().ctx.masterKey, await p.saved());
	for (const value of ["朱海", "Technician", "技師", "技師 Technician"])
		expect(filter?.hidden(value)).toBe(true);
});

it("each script of a moved department is private while a shared title stays visible", async () => {
	const p = await undoDeleteAndSend(
		{ identities: [job()] },
		{
			identities: [
				identity({ latin: "Western" }, [{ latin: "Buyer" }], {
					isPrimary: true,
					department: { latin: "AmberDelta", local: "管理部" },
				}),
			],
		},
	);
	await p.change(bio("Call AmberDelta tonight"));
	expect((await openUpdate()).payload_json).not.toContain("AmberDelta");
	const filter = linkErasure(fixture().ctx.masterKey, await p.saved());
	expect(filter?.hidden("管理部")).toBe(true);
	expect(filter?.hidden("Buyer")).toBe(false);
});

it("a line break cannot expose a multiword department", async () => {
	const p = await undoDeleteAndSend();
	await p.change(bio("Call Coastal\nResearch tonight"));
	expect((await openUpdate()).payload_json).not.toContain("Coastal");
});

it("one shared word preserves the note kept in Google and its later edits", async () => {
	const p = await setup({ note: "Office hours" }, { note: copiedNote });
	await p.undo();
	const value = "New delivery instructions";
	await p.change(bio(value));
	await decide("keep_google");
	expect(JSON.stringify(await p.saved())).toContain(value);
	await p.erase();
	expect.soft(JSON.stringify(await p.saved())).toContain(value);
	expect
		.soft(linkErasure(fixture().ctx.masterKey, await p.saved())?.hidden(value, true))
		.toBe(false);
	await p.change(bio(`${value} for Tuesday`));
	const current = (await questions()).find((q) => q.status === "open");
	expect(current?.payload_json).toContain(`${value} for Tuesday`);
});

it("a reformatted erased mobile remains manual through Take", async () => {
	const value = "+886911555666",
		formatted = "+886 911 555 666";
	const p = await undoDeleteAndSend({}, { contacts: [contact("mobile", value)] });
	await p.change({ phoneNumbers: [{ type: "Mobile", value: formatted }] });
	const row = await openUpdate();
	expect.soft(row.payload_json).not.toContain(formatted);
	expect
		.soft(reviewPayload(row, "google_update").received)
		.toMatchObject({ manual: ["phones"], destinations: [] });
	await takeUpdate();
	const { db } = fixture().ctx;
	expect.soft((await getPerson(db, p.keeper)).contacts).toEqual([]);
	for (const table of [
		"contact_point",
		"review_item",
		"person",
		"change_log",
		"google_link",
		"job",
	] as const) {
		const rows = await db.selectFrom(table).selectAll().execute();
		expect.soft(JSON.stringify(rows), table).not.toMatch(/911555666|911 555 666/);
	}
});

it("phone comparisons fold local formatting and keep distinct extensions", async () => {
	const value = "+886223456789";
	const p = await undoDeleteAndSend(
		{},
		{ contacts: [contact("phone", value, { extension: "123" })] },
	);
	await p.change({
		phoneNumbers: [
			{ type: "Home", value: "02-2345-6789 ext. 123" },
			{ type: "Home", value: `${value},124` },
		],
	});
	const row = await openUpdate();
	expect.soft(row.payload_json).not.toContain("2345-6789");
	expect.soft(row.payload_json).toContain(`${value},124`);
	await takeUpdate();
	expect((await getPerson(fixture().ctx.db, p.keeper)).contacts).toMatchObject([
		{ extension: "124" },
	]);
});

it("initial and refreshed extra previews show only the re-entered phone", async () => {
	const value = "+886911555666",
		other = "+886933777888";
	const p = await undoDeleteAndSend(
		{},
		{ contacts: [contact("mobile", value), contact("mobile", other)] },
	);
	await p.edit((e) => e.contacts.push(contact("mobile", value)));
	const next = await add(
		person({ latin: "Taylor Clark" }, { contacts: [contact("mobile", other)] }),
	);
	await send();
	expect(JSON.stringify((await p.saved()).phoneNumbers.google)).toContain(value);
	const { ctx, control } = fixture();
	await mergePeople(ctx, next, p.keeper, "owner");
	control.google.edit(p.name, {
		phoneNumbers: [
			{ type: "Mobile", value },
			{ type: "Mobile", value: other },
		],
	});
	await send();
	async function preview() {
		const row = (await questions()).find((q) => q.kind === "google_merged" && q.status === "open");
		expect.assert(row);
		const payload = reviewPayload(row, "google_merged");
		expect(payload.mergedId).toBe(p.keeper);
		expect.soft(payload.google.phones?.entries).toMatchObject([{ value }, { value: "…" }]);
		return { row, hash: payload.hash };
	}
	const { row, hash } = await preview();
	control.google.edit(p.name, bio("New note"));
	await expect(
		answerReviewItem(ctx, row.id, { action: "google_merged", decision: "delete", hash }, "owner"),
	).rejects.toMatchObject({ code: "conflict" });
	expect((await preview()).hash).not.toBe(hash);
});

it("a substring of the keeper note cannot exempt a nickname", async () => {
	const p = await setup({ note: "Master schedule" }, { nickname: "aster" });
	await correctBeforeDeletion(p);
	await p.erase();
	await p.change({ nicknames: [{ value: "Aster" }] });
	expect.soft((await openUpdate()).payload_json).not.toContain("Aster");
	await takeUpdate();
	expect(await getPerson(fixture().ctx.db, p.keeper)).toMatchObject({
		nickname: "",
		note: "Master schedule",
	});
});

it("a phrase across biography rows hides only those rows through Take", async () => {
	const p = await undoDeleteAndSend({ note: "Office hours" }, { note: copiedNote });
	await p.change(bio("orchid delivery", "tomorrow morning", "Packing list"));
	expect.soft((await openUpdate()).payload_json).not.toContain("orchid");
	await takeUpdate();
	const { biographies } = await p.saved();
	expect(biographies.google).toMatchObject([{}, {}, { value: "Packing list" }]);
	expect(JSON.stringify(biographies)).not.toMatch(/orchid|tomorrow/);
});

it.each(["familyName", "middleName"])(
	"a nickname split across givenName and %s hides only its parts",
	async (part) => {
		const p = await undoDeleteAndSend({}, { nickname: "Saffron Sparrow" });
		await p.change({
			names: [
				{ givenName: "Saffron", familyName: "Jones", [part]: "Sparrow", honorificPrefix: "Dr" },
			],
		});
		const payload = reviewPayload(await openUpdate(), "google_update");
		const row = payload.received?.after.name?.entries[0];
		expect(row).toMatchObject({ givenName: "…", [part]: "…", honorificPrefix: "Dr" });
		if (part === "middleName") expect(row?.familyName).toBe("Jones");
		await takeUpdate();
		expect(JSON.stringify((await p.saved()).names)).not.toMatch(/Saffron|Sparrow/);
	},
);

it("deletion checks local, resend and answer text independently of the Google note", async () => {
	const p = await setup({ note: "Office hours" }, { note: copiedNote });
	await correctBeforeDeletion(p);
	await p.change(bio("New instructions"));
	const row = await openUpdate();
	await takeUpdate();
	// A restored comparison may have a different local snapshot and
	// pending write. Neither side can be inferred from the remote copy.
	const saved = await p.saved();
	saved.biographies.mine = bio(`Local ${phrase}`).biographies;
	saved.biographies.resend = bio(`Resend ${phrase}`).biographies;
	const { db } = fixture().ctx;
	await db
		.updateTable("google_link")
		.set({ baseline_json: JSON.stringify(saved) })
		.where("person_id", "=", p.keeper)
		.execute();
	await db
		.updateTable("review_item")
		.set({
			resolution_json: JSON.stringify({
				decision: "take_google",
				after: { notes: `Answer ${phrase}` },
			}),
		})
		.where("id", "=", row.id)
		.execute();
	await p.erase();
	const { biographies } = await p.saved();
	expect.soft(JSON.stringify(biographies)).not.toContain(phrase);
	expect.soft(biographies.google).toMatchObject([{ value: "New instructions" }]);
	expect(JSON.stringify(await questions())).not.toContain(phrase);
});

it("protects both contributors’ phrases when the first deletion already hid the biography", async () => {
	const p = await setup({ note: "Office hours" }, { note: copiedNote });
	const { ctx } = fixture();
	const second = await add(
		person({ latin: "Taylor Chen" }, { note: "Collect violet tickets today" }),
	);
	await mergePeople(ctx, p.keeper, second, "owner");
	expect(await send()).toMatchObject({ updated: 1 });
	await undoMergePeople(ctx, second, "owner");
	await p.undo();
	await p.erase();
	await deletePerson(ctx, second, { deleteCards: true }, "owner");
	expect(await send()).toMatchObject({ conflicts: 0 });
	const filter = linkErasure(ctx.masterKey, await p.saved());
	expect.assert(filter);
	expect(filter.hidden(phrase, true)).toBe(true);
	expect(filter.hidden("violet tickets today", true)).toBe(true);
	expect(filter.hidden("Office hours", true)).toBe(false);
});

it("hiding a copied phrase never indexes neighboring Google prose or keeper phrases", async () => {
	const p = await setup({ note: "Please schedule orchid delivery" }, { note: copiedNote });
	await p.undo();
	await p.change(bio(`Reminder: ${phrase}. Pick up luggage.`));
	await decide("keep_google");
	await p.erase();
	const filter = linkErasure(fixture().ctx.masterKey, await p.saved());
	expect(filter?.hidden(phrase, true)).toBe(true);
	expect.soft(filter?.hidden("Pick up luggage", true)).toBe(false);
	expect(filter?.hidden("Schedule orchid delivery", true)).toBe(false);
});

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

it("clears the deleted keeper from a returned Google link and corrects the same contact", async () => {
	const p = await returnedLink();
	await p.erase();
	const saved = await p.saved();
	for (const value of ["David", "Wang", p.nickname, p.note, p.other.value])
		expect(JSON.stringify(saved)).not.toContain(value);
	expect(saved.phoneNumbers.mine).toEqual([p.own]);
	const index = linkErasure(fixture().ctx.masterKey, saved);
	expect(index?.hidden("orchid delivery tomorrow", true)).toBe(true);
	expect(index?.hidden(p.mine, true)).toBe(false);
	expect(JSON.stringify(p.remote())).toContain(p.note);
	expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
	expect(p.remote()).toMatchObject({
		names: [{ givenName: "Mei Chen", familyName: "" }],
		biographies: [{ value: p.mine }],
		phoneNumbers: [p.own],
	});
	expect(JSON.stringify(p.remote())).not.toContain(p.nickname);
});

it.each([false, true])(
	"cleans returned link Review history and retains a pending correction (answered %s)",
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
		if (answered) {
			expect(saved.phoneNumbers.resend).toEqual([replacement]);
			expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
			expect(p.remote()?.phoneNumbers).toEqual([replacement]);
		}
	},
);

it("remembers the merged write after a corrective send on a returned link", async () => {
	const p = await returnedLink();
	const { ctx } = fixture();
	const keeper = await getPerson(ctx.db, p.keeper);
	const changed = editFromDetail(keeper);
	changed.nickname = "Never sent";
	changed.note = "A different appointment";
	await savePerson(ctx, p.keeper, { edit: changed, baseUpdatedAt: keeper.updatedAt }, "owner");
	await archivePerson(ctx, p.keeper, "owner");
	const detail = await getPerson(ctx.db, p.source);
	const edit = editFromDetail(detail);
	edit.note = "Office hours on Thursday";
	await savePerson(ctx, p.source, { edit, baseUpdatedAt: detail.updatedAt }, "owner");
	expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
	await p.erase();
	const saved = await p.saved();
	expect(saved.biographies).toMatchObject({
		mine: [{ value: edit.note }],
		google: [{ value: edit.note }],
	});
	const index = linkErasure(ctx.masterKey, saved);
	expect(index?.hidden(p.nickname)).toBe(true);
	expect(index?.hidden(changed.nickname)).toBe(false);
	expect(index?.hidden(changed.note, true)).toBe(false);
	expect(index?.hidden("orchid delivery tomorrow", true)).toBe(true);
	expect(index?.hidden(edit.note, true)).toBe(false);
});

it("cleans a returned link inherited again and preserves the source's re-entered nickname", async () => {
	const p = await returnedLink();
	const { ctx } = fixture();
	const detail = await getPerson(ctx.db, p.source);
	const edit = editFromDetail(detail);
	edit.nickname = p.nickname;
	await savePerson(ctx, p.source, { edit, baseUpdatedAt: detail.updatedAt }, "owner");
	const next = await add(person({ latin: "Taylor Clark" }));
	await mergePeople(ctx, next, p.source, "owner");
	await p.erase();
	const inherited = await link(next);
	expect(inherited.baseline_json).not.toContain(p.note);
	expect(inherited.baseline_json).toContain(p.nickname);
	const history = await ctx.db.selectFrom("change_log").selectAll().execute();
	expect(JSON.stringify(history)).not.toContain(p.note);
	await undoMergePeople(ctx, p.source, "owner");
	expect((await link(p.source)).baseline_json).toBe(inherited.baseline_json);
});

it("masks a copied phrase and reformatted phone on a returned link while keeping a shared word", async () => {
	const { ctx, control } = fixture();
	await writeSetting(ctx.db, ctx.now().toISOString(), "preferences", {
		...(await readSetting(ctx.db, "preferences")),
		defaultRegion: "US",
	});
	const p = await returnedLink("New delivery instructions", "+12025550146");
	await archivePerson(ctx, p.keeper, "owner");
	expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
	const formatted = "(202) 555-0146";
	control.google.edit(p.name, {
		...bio(`Reminder: ${phrase}`),
		phoneNumbers: [p.own, { type: "Mobile", value: formatted }],
	});
	expect(await receive()).toMatchObject({ changed: 1 });
	const before = await openUpdate();
	expect(before.payload_json).toContain(phrase);
	expect(before.payload_json).toContain(formatted);
	await p.erase();
	expect(await questions()).not.toContainEqual(expect.objectContaining({ id: before.id }));
	expect((await p.saved()).biographies.google).toMatchObject([{ value: p.mine }]);
	expect(await receive()).toMatchObject({ changed: 1 });
	const row = await openUpdate();
	expect(row.payload_json).not.toContain(phrase);
	expect(row.payload_json).not.toContain(formatted);
	const { received } = reviewPayload(row, "google_update");
	expect(received?.before.notes).toMatchObject({ entries: [{ value: p.mine }] });
	expect(received?.after.notes).toMatchObject({ entries: [{ value: "…" }] });
	expect(received?.after.phones).toMatchObject({ added: [{ value: "…" }] });
	expect(received?.manual).toContain("phones");
});

const actor = "owner";
const merge = (source: string, keeper: string) => mergePeople(fixture().ctx, keeper, source, actor);
const undo = (source: string) => undoMergePeople(fixture().ctx, source, actor);
const erase = (id: string) => deletePerson(fixture().ctx, id, { deleteCards: true }, actor);
const archive = (id: string) => archivePerson(fixture().ctx, id, actor);
const nickname = "MagentaSparrow";
const mobile = "+886911555666";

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

it("a previous merged send remains protected after two replacements", async () => {
	const p = await inheritLink({ nickname });
	expect(await p.write()).toContain(nickname);
	for (const value of ["CopperRaven", "IvoryStork"]) {
		await edit(p.k, (e) => {
			e.nickname = value;
		});
		expect(await p.write()).toContain(value);
	}
	await p.correct();
	expect(await p.incoming({ nicknames: [{ value: nickname }] })).toContain(nickname);
	await erase(p.k);
	expect.soft(JSON.stringify(await questions())).not.toContain(nickname);
	const index = await p.index();
	for (const value of [nickname, "CopperRaven", "IvoryStork"])
		expect.soft(index?.hidden(value), value).toBe(true);
});

it("a changed contact split by undo survives correction under a different ID", async () => {
	const p = await inheritLink({}, { contacts: [contact("mobile", "+886912111222")] });
	await edit(p.k, (e) => {
		const c = e.contacts[0];
		expect.assert(c);
		c.value = mobile;
	});
	const sent = JSON.parse(await p.write()).phoneNumbers;
	expect(sent.mine[0].value).toBe(mobile);
	await p.correct();
	const copy = (await getPerson(fixture().ctx.db, p.k)).contacts[0];
	expect(copy?.value).toBe(mobile);
	expect(copy?.id).not.toBe(sent.contactIds[0]);
	await erase(p.k);
	const returned = "0911 555 666";
	const payload = await p.incoming({ phoneNumbers: [{ value: returned, type: "Mobile" }] });
	expect(payload).not.toContain(returned);
	expect(JSON.parse(payload).received.manual).toContain("phones");
	expect(JSON.parse(payload).received.destinations).toEqual([]);
});

it.each(["account", "label", "department", "title", "employer", "followup"] as const)(
	"protects a returned %s without its surrounding text",
	async (kind) => {
		const secret = "VermilionOcean";
		const role = identity(
			{ latin: kind === "employer" ? secret : "Acme", local: "公司" },
			[{ latin: kind === "title" ? secret : "Lead", local: "主管" }],
			{
				isPrimary: true,
				department: { local: "部門", latin: kind === "department" ? secret : "Music" },
			},
		);
		const p = await inheritLink(
			kind === "account"
				? { contacts: [contact("wechat", secret)] }
				: kind === "label"
					? { contacts: [contact("mobile", mobile, { label: secret })] }
					: kind === "followup"
						? { nextFollowupDate: "2027-01-06", nextFollowupNote: secret }
						: { identities: [role] },
		);
		expect(await p.write()).toContain(secret);
		await p.correct();
		expect(await p.incoming(bio(`Call ${secret} today`))).toContain(secret);
		await erase(p.k);
		expect.soft(JSON.stringify(await questions())).not.toContain(secret);
		expect((await p.index())?.hidden(`Call ${secret} today`, true)).toBe(true);
	},
);

it("a returned bilingual job is protected in the other script order", async () => {
	const { ctx } = fixture();
	await writeSetting(ctx.db, ctx.now().toISOString(), "preferences", {
		...(await readSetting(ctx.db, "preferences")),
		language: "zh-TW",
	});
	const p = await inheritLink({
		identities: [
			identity({ latin: "VermilionOcean", local: "海洋公司" }, [{ latin: "Lead" }], {
				isPrimary: true,
			}),
		],
	});
	expect(await p.write()).toContain("海洋公司 VermilionOcean");
	await p.correct();
	await erase(p.k);
	expect(await p.incoming(bio("Call VermilionOcean 海洋公司 today"))).not.toContain(
		"VermilionOcean",
	);
});

it("a later merge that never sent cannot stand in for a removed merged role", async () => {
	const p = await inheritLink({
		identities: [
			identity({ latin: "PrivateCompany" }, [{ latin: "PrivateTitle" }], { isPrimary: true }),
		],
	});
	expect(await p.write()).toContain("PrivateCompany");
	await p.correct();
	expect(JSON.stringify(await p.saved())).not.toContain("PrivateCompany");
	const third = await add(
		person({ latin: "Taylor Clark" }, { note: "Collect violet tickets today" }),
	);
	await merge(third, p.k);
	await erase(p.k);
	const index = await p.index();
	expect(index?.hidden("PrivateCompany")).toBe(true);
	expect(index?.hidden("Collect violet tickets", true)).toBe(false);
});

it("an unsent later merge cannot introduce a new erased note", async () => {
	const p = await inheritLink({ note: copiedNote });
	expect(await p.write()).toContain(copiedNote);
	await undo(p.a);
	const third = await add(
		person({ latin: "Taylor Clark" }, { note: "Collect violet tickets today" }),
	);
	await merge(third, p.k);
	await archive(p.k);
	expect(await send()).toMatchObject({ created: 0, updated: 1, conflicts: 0 });
	expect(fixture().control.google.contacts.get(p.name)?.biographies).toEqual(
		bio("Office hours").biographies,
	);
	const unrelated = "Please collect violet tickets tomorrow";
	expect(await p.incoming(bio(unrelated))).toContain(unrelated);
	await erase(p.k);
	expect.soft(JSON.stringify(await questions())).toContain(unrelated);
	expect((await p.index())?.hidden(unrelated, true)).toBe(false);
});

async function nestedReturn() {
	const p = await inheritLink({ nickname, note: copiedNote });
	expect(await p.write()).toContain(copiedNote);
	const third = await add(
		person({ latin: "Taylor Clark" }, { note: "Collect violet tickets today" }),
	);
	await merge(p.k, third);
	expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
	await undo(p.k);
	await undo(p.a);
	expect(JSON.stringify(await p.saved())).toContain("Collect violet tickets today");
	await erase(p.k);
	return { p, third };
}

it("a nested inherited link returns through two undos", async () => {
	const { p } = await nestedReturn();
	const saved = JSON.stringify(await p.saved());
	expect.soft(saved).not.toContain(copiedNote);
	expect.soft(saved).not.toContain(nickname);
	expect((await p.index())?.hidden("orchid delivery tomorrow", true)).toBe(true);
});

it("deleting the middle keeper leaves the last keeper's words visible in Review", async () => {
	const { p, third } = await nestedReturn();
	expect((await getPerson(fixture().ctx.db, third)).note).toBe("Collect violet tickets today");
	await send();
	const message = "Please collect violet tickets tomorrow";
	expect.soft((await p.index())?.hidden(message, true)).toBe(false);
	expect(await p.incoming(bio(message))).toContain(message);
});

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

it("a survivor's active account still owns a shared nickname on a returned link", async () => {
	const p = await inheritLink({ nickname }, { contacts: [contact("wechat", nickname)] });
	expect(JSON.parse(await p.write()).nicknames.mine).toEqual([{ value: nickname }]);
	await p.correct();
	expect((await getPerson(fixture().ctx.db, p.a)).contacts).toContainEqual(
		expect.objectContaining({ kind: "wechat", status: "active", value: nickname }),
	);
	const message = `Call ${nickname} today`;
	expect(await p.incoming(bio(message))).toContain(message);
	await erase(p.k);
	expect.soft(JSON.stringify(await questions())).toContain(message);
	expect((await p.index())?.hidden(message, true)).toBe(false);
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

it("a legacy return uses the agreed nickname and the pending job's script order", async () => {
	const p = await inheritLink({ nickname });
	await p.write();
	await edit(p.k, (e) => {
		e.nickname = "Never sent";
		e.identities.push(
			identity({ local: "海洋公司", latin: "Vermilion Ocean" }, [{ latin: "Lead" }], {
				isPrimary: true,
			}),
		);
	});
	await legacyAgreement(p.k, {
		fields: ["nicknames", "organizations"],
		language: "zh-TW",
		written: newId(),
	});
	await undo(p.a);
	await erase(p.k);
	const index = await p.index();
	expect(index?.hidden(nickname)).toBe(true);
	expect(index?.hidden("Never sent")).toBe(false);
	expect(index?.hidden("海洋公司 Vermilion Ocean")).toBe(true);
});

it("reconstructs each legacy field from its first later edit", async () => {
	const p = await inheritLink({ nickname });
	await p.write();
	await edit(p.k, (e) => {
		e.note = copiedNote;
	});
	await p.write();
	await legacyAgreement(p.k);
	await p.correct();
	await edit(p.k, (e) => {
		e.note = "Appointment cancelled";
	});
	await erase(p.k);
	const index = await p.index();
	expect(index?.hidden(phrase, true)).toBe(true);
	expect(index?.hidden("Appointment cancelled", true)).toBe(false);
});

it("a legacy correction excludes a later unsent contact and a shared name", async () => {
	const p = await inheritLink({ contacts: [contact("mobile", mobile)] });
	await edit(p.k, (e) => {
		e.name.latin = "David Chen";
	});
	await p.write();
	await legacyAgreement(p.k);
	await p.correct();
	const other = "+886977001111";
	const third = await add(
		person({ latin: "Taylor Clark" }, { contacts: [contact("mobile", other)] }),
	);
	await merge(third, p.k);
	await erase(p.k);
	const index = await p.index();
	expect(index?.hidden(mobile)).toBe(true);
	expect(index?.hidden(other)).toBe(false);
	expect(index?.hidden("Chen")).toBe(false);
});

it("a legacy combined note protects the private paragraph as a full field", async () => {
	const p = await inheritLink({ note: copiedNote });
	await p.write();
	await legacyAgreement(p.k);
	await undo(p.a);
	await erase(p.k);
	expect((await p.index())?.hidden(copiedNote)).toBe(true);
});

it("a legacy transfer exempts a personal note also owned as an independent field", async () => {
	const p = await setup({ nickname }, { note: nickname });
	await legacyAgreement(p.keeper);
	await p.undo();
	await p.erase();
	expect(linkErasure(fixture().ctx.masterKey, await p.saved())?.hidden(nickname) ?? false).toBe(
		false,
	);
});

it("leaves a pre-merge email containing a later private nickname unchanged", async () => {
	const p = await inheritLink(
		{ nickname },
		{ contacts: [contact("email", `${nickname}@example.test`)] },
	);
	const prior = JSON.parse((await link(p.k)).baseline_json).emailAddresses;
	await p.write();
	await undo(p.a);
	await erase(p.k);
	expect((await p.saved()).emailAddresses).toEqual(prior);
});

it("keeps a corrected phone under the original ID after undo splits the edit", async () => {
	const original = "+886912111222";
	const p = await inheritLink({}, { contacts: [contact("mobile", original)] });
	await edit(p.k, (e) => {
		const c = e.contacts[0];
		expect.assert(c);
		c.value = mobile;
	});
	await p.write();
	await p.correct();
	const prior = (await p.saved()).phoneNumbers;
	expect(prior.mine[0].value).toBe(original);
	await erase(p.k);
	expect((await p.saved()).phoneNumbers).toEqual(prior);
});

it("a multiword job keeps a shared script alone and hides both combined orders", async () => {
	const local = "紅海公司",
		latin = "Vermilion Ocean";
	const p = await inheritLink(
		{ identities: [identity({ local, latin }, [{ latin: "Lead" }], { isPrimary: true })] },
		{ contacts: [contact("wechat", local), contact("line", latin)] },
	);
	await p.write();
	await p.correct();
	await erase(p.k);
	const index = await p.index();
	for (const value of [local, latin, "Ocean", "Mobile"])
		expect(index?.hidden(value, true), value).toBe(false);
	for (const value of [`${local} ${latin}`, `${latin} ${local}`])
		expect(index?.hidden(value, true), value).toBe(true);
});

it("leaves generated mobile labels and unsent nickname edits visible", async () => {
	const p = await inheritLink({ nickname, contacts: [contact("mobile", mobile)] });
	await p.write();
	await edit(p.k, (e) => {
		e.nickname = "Never sent";
	});
	await edit(p.k, (e) => {
		e.nickname = "CopperRaven";
	});
	await p.write();
	await p.correct();
	await erase(p.k);
	const index = await p.index();
	expect(index?.hidden("Mobile")).toBe(false);
	expect(index?.hidden("Never sent")).toBe(false);
	expect(index?.hidden(nickname)).toBe(true);
});

it("does not compare a pre-merge name spanning two columns to a later nickname", async () => {
	const p = await inheritLink({ nickname: "ei Che" });
	const before = JSON.parse((await link(p.k)).baseline_json).names;
	await edit(p.k, (e) => {
		e.name.latin = "Mei Chen";
	});
	await p.write();
	await undo(p.a);
	expect((await p.saved()).names).toEqual(before);
	await erase(p.k);
	expect((await p.saved()).names).toEqual(before);
});

it("uses the original comparison key for a deletion after a returned link changes keys", async () => {
	const original = fixture().ctx.masterKey;
	const p = await inheritLink({ note: copiedNote });
	await p.write();
	await p.correct();
	const before = await p.saved();
	expect(JSON.stringify(before)).not.toContain("orchid");
	await changeKey();
	await erase(p.k);
	const after = await p.saved();
	expect(after.erased.check).toBe(before.erased.check);
	expect((await p.index())?.hidden("Unrelated", true)).toBe(true);
	const restored = linkErasure(original, after);
	expect(restored?.hidden(phrase, true)).toBe(true);
	expect(restored?.hidden("Unrelated", true)).toBe(false);
});

it("retains ownership of a nickname independently sent and changed again after undo", async () => {
	const p = await inheritLink({ nickname });
	await p.write();
	await p.correct();
	for (const value of [nickname, "Later nickname"]) {
		await edit(p.a, (e) => {
			e.nickname = value;
		});
		expect(await send()).toMatchObject({ updated: 1 });
	}
	expect(await p.incoming(bio("Call MagentaSparrow today"))).toContain(nickname);
	await erase(p.k);
	expect(JSON.stringify(await questions())).toContain(nickname);
	expect((await p.index())?.hidden(nickname)).toBe(false);
});

it("deleting the outer keeper follows the stable link back through both undos", async () => {
	const p = await inheritLink({ note: copiedNote });
	await p.write();
	const outer = await add(
		person({ latin: "Taylor Clark" }, { note: "Collect violet tickets today" }),
	);
	await merge(p.k, outer);
	expect(await send()).toMatchObject({ updated: 1 });
	await undo(p.k);
	await undo(p.a);
	await erase(outer);
	const index = await p.index();
	expect(index?.hidden("collect violet tickets", true)).toBe(true);
	expect(index?.hidden(phrase, true)).toBe(false);
});

it("consumes a legacy pending removal even without a nonempty agreed field", async () => {
	const p = await inheritLink({});
	await legacyAgreement(p.k, { fields: ["nicknames"], language: "zh-TW", written: newId() });
	await undo(p.a);
	await erase(p.k);
	expect(await p.saved()).not.toHaveProperty("mergedSend");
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

it("keeps the outer contribution erasable after deletion removes the middle merge log", async () => {
	const { p, third } = await nestedReturn();
	await erase(third);
	const index = await p.index();
	expect(index?.hidden("collect violet tickets", true)).toBe(true);
	expect(index?.hidden(phrase, true)).toBe(true);
});

it("withholds unrelated changes when an additional merge exceeds the stored bucket limit", async () => {
	const p = await inheritLink({ nickname });
	await p.write();
	const saved = JSON.parse((await link(p.k)).baseline_json);
	// Seed a full slot instead of performing 8,192 merges. Empty writes cost no value or phrase budget.
	const [first] = saved.erased.writes;
	saved.erased.writes = Array.from({ length: 8192 }, () => ({
		...first,
		merge: newId(),
		values: {},
		notes: [],
	}));
	await fixture()
		.ctx.db.updateTable("google_link")
		.set({ baseline_json: JSON.stringify(saved) })
		.where("person_id", "=", p.k)
		.execute();
	await edit(p.k, (e) => {
		e.nickname = "CopperRaven";
	});
	const full = JSON.parse(await p.write()).erased;
	expect(full.writes).toHaveLength(8192);
	expect(full).toMatchObject({ values: null, notes: null });
	fixture().control.google.edit(p.name, bio("Outside appointment"));
	await receive();
	const row = await openUpdate();
	expect(row.payload_json).toContain("…");
	expect(row.payload_json).not.toContain("Outside appointment");
});

it("shows unrelated incoming notes under a different key while all writes are dormant", async () => {
	const p = await inheritLink({ nickname });
	await p.write();
	await p.correct();
	await changeKey();
	const value = "Outside appointment";
	expect(await p.incoming(bio(value))).toContain(value);
});

it("keeps the survivor's dial string in prose and a reformatted number in Review", async () => {
	const p = await inheritLink({ contacts: [contact("mobile", mobile)] });
	expect(await p.write()).toContain(mobile);
	await p.correct();
	await edit(p.a, (e) => {
		e.contacts.push(contact("mobile", mobile));
	});
	await erase(p.k);
	const message = `Call ${mobile} today`;
	const number = "0911 555 666";
	const row = await p.incoming({
		...bio(message),
		phoneNumbers: [{ value: number, type: "Work" }],
	});
	expect(row).toContain(message);
	expect(row).toContain(number);
});

it("recognizes a complete sent paragraph inside a Google nickname", async () => {
	const p = await inheritLink({ note: copiedNote });
	expect(await p.write()).toContain(copiedNote);
	await p.correct();
	await erase(p.k);
	const row = await p.incoming({ nicknames: [{ value: `Reminder ${copiedNote}` }] });
	expect(row).toContain("…");
	expect(row).not.toContain(copiedNote);
});

it("protects a note sent by Send mine after a later send replaces it", async () => {
	const { ctx, control } = fixture();
	const p = await inheritLink({ note: copiedNote });
	control.google.edit(p.name, bio("New Google note"));
	expect(await send()).toMatchObject({ conflicts: 1 });
	const { row, answer } = await conflict();
	await answerReviewItem(ctx, row.id, { ...answer, decision: "send_mine" }, actor);
	expect(JSON.stringify(control.google.contacts.get(p.name)?.biographies)).toContain(copiedNote);
	await edit(p.k, (e) => {
		e.note = "New office address";
	});
	expect(await p.write()).not.toContain(copiedNote);
	await p.correct();
	await erase(p.k);
	const preview = await p.incoming(bio(`Confirm ${phrase}`));
	expect(preview).toContain("…");
	expect(preview).not.toContain(phrase);
});

it.each(["card", "role"])(
	"records the source of a %s note sent in a generated biography",
	async (kind) => {
		const p =
			kind === "card"
				? await setup({}, {}, copiedNote)
				: await setup({ identities: [job()] }, { identities: [{ ...job(), note: copiedNote }] });
		expect(JSON.stringify(p.remote()?.biographies)).toContain(copiedNote);
		const saved = await p.saved();
		expect(saved.erased.writes).toContainEqual(
			expect.objectContaining({ owner: p.source, last: saved.biographies.written }),
		);
		await p.undo();
		await p.erase();
		await p.change(bio(`Reminder ${copiedNote}`));
		expect(JSON.stringify(await questions())).not.toContain(copiedNote);
	},
);

it("attributes nested writes to the first contributor and the keeper to the inherited link's merge", async () => {
	const middle = await add(person({ latin: "Mei Chen" }, { note: "Original words" }));
	await send();
	const keeper = await add(person({ latin: "Taylor Clark" }, { note: "Office hours" }));
	const early = await add(person({ latin: "Evan Wang" }, { note: copiedNote }));
	const inner = await add(person({ latin: "David Wang" }, { note: copiedNote, nickname }));
	const first = await merge(early, keeper);
	const nested = await merge(inner, middle);
	const inherited = await merge(middle, keeper);
	expect(await send()).toMatchObject({ updated: 1 });
	const saved = JSON.parse((await link(keeper)).baseline_json);
	expect(saved.biographies.mine[0].value).toContain(copiedNote);
	expect(saved.nicknames.mine).toEqual([{ value: nickname }]);
	expect(saved.erased.writes).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ owner: keeper, merge: inherited.mergeId }),
			expect.objectContaining({
				owner: early,
				merge: first.mergeId,
				notes: expect.arrayContaining([expect.any(String)]),
			}),
			expect.objectContaining({ owner: inner, merge: nested.mergeId, notes: [] }),
		]),
	);
});

it("protects a withdrawn merged nickname even after a second handback with agreed fields", async () => {
	const a = await add(person({ latin: "Mei Chen" }));
	await send();
	const k = await add(person({ latin: "Mei Chen" }, { nickname }));
	await merge(a, k);
	expect(await send()).toMatchObject({ updated: 1 });
	expect(JSON.parse((await link(k)).baseline_json).nicknames.mine).toEqual([{ value: nickname }]);
	await edit(k, (e) => {
		e.nickname = "";
	});
	expect(await send()).toMatchObject({ updated: 1 });
	await undo(a);
	const { baseline_json, resource_name } = await link(a);
	expect(JSON.parse(baseline_json).nicknames.mine).toEqual([]);
	await edit(k, (e) => {
		e.note = copiedNote;
	});
	await merge(a, k);
	expect(await send()).toMatchObject({ updated: 1 });
	await undo(a);
	await erase(k);
	fixture().control.google.edit(resource_name, bio(`Call ${nickname}`));
	await receive();
	const row = (await conflict()).row;
	expect(row.payload_json).toContain("…");
	expect(row.payload_json).not.toContain(nickname);
});

it("an unsent repeat merge cannot hide a new nickname on the keeper's link", async () => {
	const p = await setup({}, { nickname });
	await p.undo();
	const later = "CopperRaven";
	await edit(p.source, (e) => {
		e.nickname = later;
	});
	await merge(p.source, p.keeper);
	await p.undo();
	await p.erase();
	await p.change(bio(`Call ${nickname}`, `Call ${later}`));
	const row = (await conflict()).row;
	expect(row.payload_json).not.toContain(nickname);
	expect(row.payload_json).toContain(later);
});

it("an unsent direct handback still protects the outer keeper's earlier nested send", async () => {
	const p = await inheritLink({});
	const outer = await add(person({ latin: "Taylor Clark" }, { nickname }));
	await merge(p.k, outer);
	expect(await send()).toMatchObject({ updated: 1 });
	await undo(p.k);
	await undo(p.a);
	await merge(p.a, outer);
	await undo(p.a);
	await erase(outer);
	const row = await p.incoming(bio(`Call ${nickname} today`));
	expect(row).toContain("…");
	expect(row).not.toContain(nickname);
});

it.each(["first", "second"])(
	"respects a shared nickname owned before only the %s handback",
	async (shared) => {
		const p = await inheritLink(
			{ nickname: "CopperRaven" },
			{ nickname: shared === "first" ? nickname : "" },
		);
		for (const round of ["first", "second"]) {
			if (round === "second") {
				await restorePerson(fixture().ctx, p.k, actor);
				await merge(p.a, p.k);
			}
			await edit(p.k, (e) => {
				e.nickname = "CopperRaven";
			});
			await p.write();
			if (round === shared) {
				await edit(p.k, (e) => {
					e.nickname = nickname;
				});
				expect(await p.write()).toContain(nickname);
			}
			await undo(p.a);
			await archive(p.k);
			await edit(p.a, (e) => {
				e.nickname = round === "first" && shared === "second" ? nickname : "";
			});
			expect(await send()).toMatchObject({ updated: 1 });
		}
		const message = `Call ${nickname} today`;
		expect(await p.incoming(bio(message))).toContain(message);
		await erase(p.k);
		expect(JSON.stringify(await questions())).toContain(message);
		const index = await p.index();
		expect(index?.hidden(nickname)).toBe(false);
		expect(index?.hidden("CopperRaven")).toBe(true);
	},
);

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

it("clears an old answered question when the replacement link has its own write history", async () => {
	const { ctx, control } = fixture();
	const p = await inheritLink({ nickname });
	await p.write();
	await p.correct();
	expect(await p.incoming(bio(`Call ${nickname} today`))).toContain(nickname);
	const old = await openUpdate();
	const { hash, etag } = reviewPayload(old, "google_update");
	await answerReviewItem(
		ctx,
		old.id,
		{ action: "google_update", decision: "keep_mine", hash, etag },
		actor,
	);
	control.google.deleteContact(p.name);
	await send();
	const row = (await questions()).find((q) => q.kind === "google_deleted" && q.status === "open");
	expect.assert(row);
	await answerReviewItem(
		ctx,
		row.id,
		{ action: "google_deleted", decision: "recreate", resourceName: p.name },
		actor,
	);
	const other = await add(person({ latin: "Taylor Clark" }, { note: "New appointment" }));
	await merge(other, p.a);
	await send();
	const replacement = await link(p.a);
	expect(replacement.resource_name).not.toBe(p.name);
	expect(JSON.parse(replacement.baseline_json).erased.writes.length).toBeGreaterThan(0);
	expect(JSON.stringify(await questions())).toContain(nickname);
	await erase(p.k);
	expect(JSON.stringify(await questions())).not.toContain(nickname);
	expect(await link(p.a)).toEqual(replacement);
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

it("does not treat a person ID typed in a note as evidence on another holder's link", async () => {
	const p = await inheritLink({ note: "Office appointment" });
	const outer = await add(person({ latin: "Mei Chen" }, { nickname }));
	await merge(p.k, outer);
	expect(await send()).toMatchObject({ updated: 1 });
	await undo(p.k);
	const original = fixture().control.google.contacts.get(p.name)?.biographies;
	fixture().control.google.edit(p.name, bio(`Call ${nickname} today`));
	await receive();
	const row = (await questions()).find((q) => q.person_id === p.k && q.status === "open");
	expect.assert(row);
	expect(row.payload_json).toContain(nickname);
	fixture().control.google.edit(p.name, { biographies: original });
	await undo(p.a);
	await archive(p.k);
	await archive(outer);
	// The original owner reclaims the outer keeper's values. The middle
	// keeper never did and their earlier question still needs cleanup.
	await edit(p.a, (e) => {
		e.nickname = nickname;
		e.note = `See contact ${outer}`;
	});
	expect(await send()).toMatchObject({ updated: 1 });
	const saved = await p.saved();
	expect(saved.biographies.mine[0].value).toContain(outer);
	expect(saved.erased.writes).toContainEqual(expect.objectContaining({ owner: p.k }));
	expect(saved.erased.writes).not.toContainEqual(expect.objectContaining({ owner: outer }));
	expect(JSON.stringify(await questions())).toContain(nickname);
	await erase(outer);
	expect(JSON.stringify(await questions())).not.toContain(nickname);
	expect(await p.saved()).toEqual(saved);
});

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { draft, draftIdentity, relationship } from "../../../test/helpers/drafts.ts";
import { googleFixture } from "../../../test/helpers/google.ts";
import { renderTestCard } from "../../../test/helpers/images.ts";
import { legacyMergeRecord } from "../../../test/helpers/legacy-merge.ts";
import { contact, identity, person } from "../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { type PersonEdit, ROLE_LIMITS } from "../../shared/edit.ts";
import { newId } from "../../shared/ids.ts";
import { reviewSubject } from "../../shared/review.ts";
import type { AppContext } from "../context.ts";
import { googleStatus, googleWorker, queueReceive, queueSend } from "../google/jobs.ts";
import { createCard, getCardDetail } from "./cards.ts";
import { currentMerge } from "./changelog.ts";
import { confirmCard } from "./confirm.ts";
import { deletePerson } from "./lifecycle.ts";
import { mergeIdentities, mergePeople, undoMergeIdentities, undoMergePeople } from "./merge.ts";
import type { PersonMergeRecord } from "./merge-record.ts";
import { savePerson } from "./people.ts";
import { snapshotPersonEdit } from "./people-read.ts";
import { getReviewRow, openReviewItem, reviewPayload } from "./review.ts";
import { answerReviewItem } from "./review-actions.ts";

let ctx: AppContext;
const actor = "owner";
const save = (id: string | null, edit: PersonEdit) =>
	savePerson(ctx, id, { edit, baseUpdatedAt: null }, actor);
const add = async (latin: string, extra: Partial<PersonEdit> = {}) =>
	(await save(null, person({ latin }, extra))).id;
const merge = (source: string, keeper: string) => mergePeople(ctx, keeper, source, actor);
const undo = (source: string) => undoMergePeople(ctx, source, actor);
const question = (id: string) => getReviewRow(ctx.db, id);
async function edit(id: string) {
	const doc = await snapshotPersonEdit(ctx.db, id);
	expect.assert(doc);
	return doc;
}

async function olderRecord(source: string, strip: (record: PersonMergeRecord) => void) {
	await legacyMergeRecord(ctx.db, source);
	const row = await currentMerge(ctx.db, source, "merge");
	expect.assert(row?.after_json);
	const record = JSON.parse(row.after_json) as PersonMergeRecord;
	strip(record);
	await ctx.db
		.updateTable("change_log")
		.set({ after_json: JSON.stringify(record) })
		.where("id", "=", row.id)
		.execute();
}

describe("Google contacts after undo", () => {
	const fixture = googleFixture();
	beforeEach(async () => {
		ctx = fixture().ctx;
		await fixture().connect();
	});
	const link = (id: string) =>
		ctx.db
			.selectFrom("google_link")
			.selectAll()
			.where("person_id", "=", id)
			.executeTakeFirstOrThrow();
	async function send() {
		const job = await queueSend(ctx);
		await googleWorker(ctx).idle();
		expect((await googleStatus(ctx)).last).toMatchObject({ jobId: job.id, failed: 0, error: null });
	}

	it.each(["same", "replacement"])(
		"compares resource names for a legacy inherited link with the %s contact",
		async (version) => {
			const source = await add("David Wang");
			await send();
			const original = await link(source);
			const keeper = await add("Ming Wang");
			await merge(source, keeper);
			// Merges before 16fdb72 (on main, never released) kept no link id in the baseline.
			await olderRecord(source, (record) => {
				expect.assert(record.googleLinkBeforeMerge);
				const baseline = JSON.parse(record.googleLinkBeforeMerge.baseline_json);
				delete baseline.linkId;
				record.googleLinkBeforeMerge.baseline_json = JSON.stringify(baseline);
			});
			if (version === "replacement") {
				fixture().control.google.deleteContact(original.resource_name);
				await send();
				const row = await ctx.db
					.selectFrom("review_item")
					.selectAll()
					.where("kind", "=", "google_deleted")
					.where("status", "=", "open")
					.executeTakeFirstOrThrow();
				await answerReviewItem(
					ctx,
					row.id,
					{
						action: "google_deleted",
						decision: "recreate",
						...reviewPayload(row, "google_deleted"),
					},
					actor,
				);
				await send();
			}
			const current = await link(keeper);
			await undo(source);
			if (version === "same") {
				expect(await ctx.db.selectFrom("google_link").selectAll().execute()).toEqual([original]);
			} else {
				expect(current.resource_name).not.toBe(original.resource_name);
				expect(await link(keeper)).toEqual(current);
				const baseline = JSON.parse(original.baseline_json);
				delete baseline.linkId;
				expect(await link(source)).toEqual({
					...original,
					baseline_json: JSON.stringify(baseline),
				});
			}
		},
	);

	it("keeps the other merge's pending Google decision on the same keeper", async () => {
		const keeper = await add("David Wang");
		const first = await add("Ming Wang");
		const second = await add("Da Ming");
		await send();
		await merge(first, keeper);
		await merge(second, keeper);
		await send();
		const rows = await ctx.db
			.selectFrom("review_item")
			.selectAll()
			.where("kind", "=", "google_merged")
			.where("status", "=", "open")
			.execute();
		const forSource = (id: string) =>
			rows.find((row) => reviewPayload(row, "google_merged").mergedId === id);
		const other = forSource(second),
			returned = forSource(first);
		expect.assert(other && returned);
		await undo(first);
		expect(await question(other.id)).toEqual(other);
		expect(await question(returned.id)).toMatchObject({
			status: "dismissed",
			resolution_json: JSON.stringify({ reason: "unmerge" }),
		});
		expect(fixture().control.google.contacts.size).toBe(3);
	});

	it("skips a saved Google preview erased with a previous contributor", async () => {
		const source = await add("David Wang", { note: "Trade show" });
		await send();
		const contributor = await add("Ming Wang", { note: "Private lunch" });
		await merge(contributor, source);
		await send();
		await undo(contributor);
		fixture().control.google.edit((await link(source)).resource_name, {
			biographies: [{ value: "New Google note" }],
		});
		const job = await queueReceive(ctx);
		await googleWorker(ctx).idle();
		expect((await googleStatus(ctx)).lastReceive?.jobId).toBe(job.id);
		const row = await ctx.db
			.selectFrom("review_item")
			.selectAll()
			.where("person_id", "=", source)
			.where("status", "=", "open")
			.where("kind", "in", ["google_update", "google_conflict"])
			.executeTakeFirstOrThrow();
		expect(row.payload_json).toContain("Private lunch");
		const keeper = await add("Da Ming");
		const record = await merge(source, keeper);
		expect(record.dismissedGoogleReviews).toMatchObject([
			{ id: row.id, fingerprint: expect.any(String) },
		]);
		const previews = () =>
			ctx.db.selectFrom("review_item").selectAll().where("id", "=", row.id).execute();
		await deletePerson(ctx, contributor, { deleteCards: true }, actor);
		expect(await previews()).toEqual([]);
		const agreement = await link(keeper);
		expect(await undo(source)).toEqual({ keptId: keeper });
		expect(await link(source)).toEqual({ ...agreement, person_id: source });
		expect(await previews()).toEqual([]);
	});
});

describe("undoing contact transfers", () => {
	let runtime: TestRuntime;
	beforeEach(async () => {
		runtime = await createTestRuntime({}, { now: () => new Date("2026-12-26T12:00:00Z") });
		ctx = runtime.ctx;
	});
	afterEach(async () => {
		await runtime.dispose();
	});
	const role = (title = "Lead", org = "Atlas") => identity({ latin: org }, [{ latin: title }]);
	const printed = (identityId: string, latin = "Lead") =>
		draftIdentity({ latin: "Atlas" }, [{ latin }], { identityId });
	const card = async () => (await createCard(ctx, { front: await renderTestCard() })).id;
	const confirm = (
		id: string,
		personId: string,
		roles: ReturnType<typeof draftIdentity>[],
		introducerPersonId: string | null = null,
	) =>
		confirmCard(
			ctx,
			id,
			{
				personId,
				draft: draft({ latin: "David Wang" }, roles),
				faceIds: [],
				isSelf: false,
				baseUpdatedAt: null,
				relationship: relationship({ introducerPersonId }),
			},
			actor,
		);
	async function firstRole(id: string) {
		const role = (await edit(id)).identities[0];
		expect.assert(role?.id);
		return { ...role, id: role.id };
	}
	const log = (keeper: string) =>
		ctx.db
			.selectFrom("change_log")
			.select(["id", "after_json"])
			.where("entity_id", "=", keeper)
			.where("entity_type", "=", "person")
			.where("action", "=", "unmerge")
			.orderBy("id", "desc")
			.executeTakeFirstOrThrow();
	const history = async (keeper: string) => {
		const row = await log(keeper);
		expect.assert(row.after_json);
		return JSON.parse(row.after_json);
	};
	// v0.1.0 merge records have none of these lists, nor the copy markers that
	// legacyMergeRecord removes.
	const legacy = (source: string) =>
		olderRecord(source, (record) => {
			delete record.originals;
			delete record.reviewChanges;
			delete record.clearedIntroductions;
			for (const role of record.identities) delete role.children;
		});

	it("recovers legacy work details from the first edit without copying the keeper's own email", async () => {
		const source = await add("David Wang", {
			identities: [{ ...role(), contacts: [contact("phone", "0223456789")] }],
		});
		const before = await edit(source);
		const keeper = await add("Ming Wang", { contacts: [contact("email", "ming@example.org")] });
		await merge(source, keeper);
		await legacy(source);
		const doc = await edit(keeper);
		const work = doc.identities[0];
		expect.assert(work?.titles[0] && work.contacts[0] && doc.contacts[0]);
		work.titles[0].title.local = "主任";
		work.contacts[0].extension = "23";
		doc.contacts[0].label = "Home";
		await save(keeper, doc);
		expect(await undo(source)).toEqual({ keptId: keeper, keptLaterAdditions: true });
		expect(await edit(source)).toEqual(before);
		const after = await edit(keeper);
		expect(after.contacts).toEqual(doc.contacts);
		expect(after.identities).toMatchObject([
			{
				titles: [{ title: { latin: "Lead", local: "主任" } }],
				contacts: [{ value: "0223456789", extension: "23" }],
			},
		]);
		expect((await history(keeper)).keptAdditions).toEqual([
			{
				fromIdentityId: work.id,
				toIdentityId: after.identities[0]?.id,
				created: true,
				titleIds: [after.identities[0]?.titles[0]?.id],
				contactIds: [after.identities[0]?.contacts[0]?.id],
				cardIds: [],
			},
		]);
	});

	it("returns only the legacy question whose card still moves back", async () => {
		const source = await add("David Wang", { identities: [role()] });
		const keeper = await add("Ming Wang");
		const work = await firstRole(source);
		const returned = await card(),
			stayed = await card();
		await confirm(returned, source, [printed(work.id, "Director")]);
		await confirm(stayed, source, [printed(work.id, "Chair")]);
		const reviews = () =>
			ctx.db.selectFrom("review_item").selectAll().where("kind", "=", "title_history").execute();
		const original = await reviews();
		const first = original.find((row) => row.card_id === returned),
			second = original.find((row) => row.card_id === stayed);
		expect.assert(first && second);
		await merge(source, keeper);
		await legacy(source);
		const doc = await edit(keeper);
		doc.identities.push({ ...role("Other", "Beacon"), cardIds: [stayed] });
		await save(keeper, doc);
		expect(await undo(source)).toEqual({
			keptId: keeper,
			skippedCardLinks: true,
			keptLaterAdditions: true,
		});
		expect((await firstRole(source)).cardIds).toEqual([returned]);
		expect((await getCardDetail(ctx.db, returned)).person?.id).toBe(source);
		expect(await question(first.id)).toEqual(first);
		expect(await question(second.id)).toMatchObject({ person_id: keeper, status: "dismissed" });
		expect((await history(keeper)).stayedMedia).toEqual({
			photoIds: [],
			faceIds: [],
			reviewItemIds: [second.id],
		});
	});

	it("ignores a temporarily folded legacy role missing from the first edit", async () => {
		const source = await add("David Wang", { identities: [role()] });
		const keeper = await add("Ming Wang", { identities: [role("Chair")] });
		const home = await firstRole(source),
			other = await firstRole(keeper);
		await merge(source, keeper);
		await legacy(source);
		await mergeIdentities(ctx, keeper, other.id, home.id, actor);
		await save(keeper, { ...(await edit(keeper)), note: "Later note" });
		await undoMergeIdentities(ctx, keeper, home.id, actor);
		await undo(source);
		expect(await firstRole(source)).toEqual(home);
		expect(await firstRole(keeper)).toEqual(other);
		expect((await edit(keeper)).note).toBe("Later note");
	});

	it("keeps an edited card with its added link and avoids restoring a self introduction", async () => {
		const source = await add("David Wang", { identities: [role()] });
		const keeper = await add("Ming Wang", { identities: [role("Chair", "Beacon")] });
		const id = await card(),
			back = await card();
		const home = await firstRole(source);
		await confirm(id, source, [printed(home.id)], keeper);
		await confirm(back, source, [printed(home.id)], keeper);
		await merge(source, keeper);
		const doc = await edit(keeper);
		expect.assert(doc.identities[0]);
		doc.identities[0].cardIds.push(id);
		await save(keeper, doc);
		expect(await undo(source)).toEqual({
			keptId: keeper,
			skippedCardLinks: true,
			keptLaterAdditions: true,
		});
		expect((await edit(keeper)).identities.map((r) => r.cardIds)).toEqual([[id], [id]]);
		expect((await firstRole(source)).cardIds).toEqual([back]);
		expect(await getCardDetail(ctx.db, id)).toMatchObject({
			person: { id: keeper },
			introducer: null,
		});
		expect(await getCardDetail(ctx.db, back)).toMatchObject({
			person: { id: source },
			introducer: { id: keeper },
		});
		expect((await history(keeper)).skippedCardIds).toEqual([id]);
	});
	it("returns an untouched legacy card on a whole role without an editor snapshot", async () => {
		const source = await add("David Wang", { identities: [role()] });
		const keeper = await add("Ming Wang");
		const id = await card();
		await confirm(id, source, [printed((await firstRole(source)).id)]);
		const before = await edit(source);
		await merge(source, keeper);
		await legacy(source);
		expect(await undo(source)).toEqual({ keptId: keeper });
		expect(await edit(source)).toEqual(before);
		expect((await getCardDetail(ctx.db, id)).person?.id).toBe(source);
		expect((await edit(keeper)).identities).toEqual([]);
	});

	it("returns the original card through an older undo with no role or addition lists", async () => {
		const keeper = await add("Ming Wang", { identities: [role()] });
		const source = await add("David Wang", { identities: [role()] });
		const other = await add("Da Ming");
		const id = await card();
		await confirm(id, source, [printed((await firstRole(source)).id)]);
		const before = await firstRole(source);
		await merge(source, keeper);
		await merge(other, keeper);
		await legacy(other);
		await undo(other);
		const row = await log(keeper);
		const previous = await history(keeper);
		// An undo by v0.1.0 recorded neither list.
		delete previous.returnedIdentityIds;
		delete previous.keptAdditions;
		await ctx.db
			.updateTable("change_log")
			.set({ after_json: JSON.stringify(previous) })
			.where("id", "=", row.id)
			.execute();
		expect(await undo(source)).toEqual({ keptId: keeper });
		expect(await firstRole(source)).toEqual(before);
		expect((await firstRole(keeper)).cardIds).toEqual([]);
	});

	it("keeps a card and title out of a third person's role when legacy undo history sorts late", async () => {
		const empty = () => identity({ latin: "Atlas" }, []);
		const owner = await add("Da Ming", { identities: [empty()] });
		const source = await add("David Wang");
		const keeper = await add("Ming Wang", { identities: [empty()] });
		const home = await firstRole(owner);
		await merge(owner, source);
		const id = await card();
		await confirm(id, source, [printed(home.id)]);
		const first = await merge(source, keeper);
		await legacy(source);
		await undo(source);
		// The card and title were added after the first transfer. They stay on a new
		// role when the old one returns to its owner.
		await undo(owner);
		const replacement = await firstRole(source);
		expect(replacement.id).not.toBe(home.id);
		const second = await merge(source, keeper);
		expect(first.cardLinks).toMatchObject([{ cardId: id, fromIdentityId: home.id }]);
		expect(second.cardLinks).toMatchObject([{ cardId: id, fromIdentityId: replacement.id }]);
		expect(second.titles).toMatchObject([
			{ id: first.titles[0]?.id, fromIdentityId: replacement.id },
		]);
		// An undo by v0.1.0 recorded no merge id. If a restored host's clock went
		// backwards into the first merge window, it pairs with the second merge.
		const marker = await ctx.db
			.selectFrom("change_log")
			.select(["id", "after_json"])
			.where("entity_type", "=", "merge")
			.where("entity_id", "=", source)
			.where("action", "=", "unmerge")
			.executeTakeFirstOrThrow();
		expect.assert(marker.after_json);
		const changes = JSON.parse(marker.after_json);
		delete changes.mergeId;
		await ctx.db
			.updateTable("change_log")
			.set({ id: newId(), after_json: JSON.stringify(changes) })
			.where("id", "=", marker.id)
			.execute();
		const before = await firstRole(keeper);
		expect(before).toMatchObject({ cardIds: [id], titles: [{ title: { latin: "Lead" } }] });
		expect(await undoMergePeople(ctx, source, actor, first.mergeId)).toEqual({
			keptId: keeper,
			skippedCardLinks: true,
		});
		expect(await firstRole(owner)).toEqual(home);
		expect(await firstRole(keeper)).toEqual(before);
		expect((await getCardDetail(ctx.db, id)).person?.id).toBe(keeper);
		expect((await history(keeper)).skippedCardIds).toEqual([id]);
	});

	it("ignores in-place copies when restoring the department on a shared role", async () => {
		const keeper = await add("Ming Wang", { identities: [role()] });
		const source = await add("David Wang", {
			identities: [{ ...role(), department: { local: "業務部", latin: "Sales" } }],
		});
		const other = await add("Da Ming", {
			identities: [{ ...role(), contacts: [contact("phone", "0223456789")] }],
		});
		const home = await firstRole(keeper);
		await merge(source, keeper);
		await merge(other, keeper);
		const doc = await edit(keeper);
		const phone = doc.identities[0]?.contacts[0];
		expect.assert(phone);
		phone.extension = "23";
		await save(keeper, doc);
		await undo(other);
		expect((await history(keeper)).keptAdditions).toMatchObject([
			{ fromIdentityId: home.id, toIdentityId: home.id, created: false },
		]);
		await undo(source);
		expect(await firstRole(keeper)).toMatchObject({
			id: home.id,
			department: home.department,
			contacts: [{ extension: "23" }],
		});
		expect((await history(keeper)).restoredFields).toEqual([
			{ personId: keeper, identityId: home.id },
		]);
		expect((await firstRole(other)).contacts).toMatchObject([{ extension: "" }]);
	});

	it("follows a shared card through a split without claiming another card from that split", async () => {
		const keeper = await add("Ming Wang");
		const first = await add("Da Ming", { identities: [role()] });
		const source = await add("David Wang", { identities: [role()] });
		const id = await card(),
			later = await card();
		await confirm(id, source, [printed((await firstRole(source)).id)]);
		const before = await firstRole(source);
		await merge(first, keeper);
		await merge(source, keeper);
		await confirm(later, keeper, [printed((await firstRole(keeper)).id)]);
		await undo(first);
		expect((await firstRole(keeper)).cardIds.sort()).toEqual([id, later].sort());
		expect(await undo(source)).toEqual({ keptId: keeper });
		expect(await firstRole(source)).toEqual(before);
		expect((await firstRole(keeper)).cardIds).toEqual([later]);
		expect((await getCardDetail(ctx.db, later)).person?.id).toBe(keeper);
	});

	it("creates a role for a later title when the one matching keeper role is full", async () => {
		const full = identity(
			{ latin: "Atlas" },
			Array.from({ length: ROLE_LIMITS.titles }, (_, i) => ({ latin: `Desk ${i + 1}` })),
		);
		const keeper = await add("Ming Wang", { identities: [full] });
		const source = await add("David Wang", { identities: [{ ...role(), note: "Private role" }] });
		const original = await firstRole(keeper),
			home = await firstRole(source);
		await merge(source, keeper);
		const doc = await edit(keeper);
		const moved = doc.identities.find((r) => r.id === home.id);
		expect.assert(moved);
		moved.titles.push(...role("Chair").titles);
		await save(keeper, doc);
		await undo(source);
		const [unchanged, created] = (await edit(keeper)).identities;
		expect(unchanged).toEqual(original);
		expect(created).toMatchObject({
			organizationId: home.organizationId,
			note: "",
			titles: [{ title: { latin: "Chair" } }],
		});
		expect((await history(keeper)).keptAdditions).toEqual([
			{
				fromIdentityId: home.id,
				toIdentityId: created?.id,
				titleIds: [created?.titles[0]?.id],
				contactIds: [],
				cardIds: [],
				created: true,
			},
		]);
		expect(await firstRole(source)).toEqual(home);
	});

	it("leaves a later merge's marked tag alone and does not report missing legacy copies", async () => {
		const tags = ["Partner", "Client"].map((name) => ({
			name,
			category: "custom" as const,
			source: "user" as const,
		}));
		const source = await add("David Wang", { tags });
		const keeper = await add("Ming Wang");
		const other = await add("Da Ming", { tags: tags.slice(0, 1) });
		await merge(source, keeper);
		await legacyMergeRecord(ctx.db, source);
		await ctx.db
			.updateTable("person_tag")
			.set({ copied_by_merge: null })
			.where("person_id", "=", keeper)
			.execute();
		await save(keeper, { ...(await edit(keeper)), tags: [] });
		const later = await merge(other, keeper);
		expect(await undo(source)).toEqual({ keptId: keeper });
		expect((await edit(keeper)).tags).toMatchObject([{ name: "Partner" }]);
		expect(
			await ctx.db
				.selectFrom("person_tag")
				.select("copied_by_merge")
				.where("person_id", "=", keeper)
				.execute(),
		).toEqual([{ copied_by_merge: later.mergeId }]);
		await undo(other);
		expect((await edit(keeper)).tags).toEqual([]);
	});

	it("leaves a comparison of two unrelated roles open on the keeper", async () => {
		const keeper = await add("Ming Wang", { identities: [role()] });
		const source = await add("David Wang", { identities: [role("Director", "Beacon")] });
		const other = await add("Da Ming", { identities: [role("Chair")] });
		await merge(source, keeper);
		const { roleReviewIds } = await merge(other, keeper);
		expect.assert(roleReviewIds?.[0]);
		const pending = await question(roleReviewIds[0]);
		expect(pending).toMatchObject({ kind: "duplicate_role", status: "open", person_id: keeper });
		await undo(source);
		expect(await question(pending.id)).toEqual(pending);
	});

	it("dismisses the title comparison when its transferred role has been removed", async () => {
		const source = await add("David Wang", { identities: [role()] });
		const keeper = await add("Ming Wang");
		const { mergeId } = await merge(source, keeper);
		const id = await card();
		const { reviewItemIds } = await confirm(id, keeper, [
			printed((await firstRole(keeper)).id, "Chair"),
		]);
		expect.assert(reviewItemIds[0]);
		const row = await question(reviewItemIds[0]);
		expect(row).toMatchObject({ kind: "title_history", status: "open" });
		await save(keeper, { ...(await edit(keeper)), identities: [] });
		expect((await question(row.id)).status).toBe("open");
		await undo(source);
		expect(await question(row.id)).toMatchObject({
			person_id: keeper,
			status: "dismissed",
			resolution_json: JSON.stringify({ reason: "person_unmerge", mergeId }),
			payload_json: row.payload_json,
		});
		expect((await getCardDetail(ctx.db, id)).person?.id).toBe(keeper);
	});

	it("deduplicates title references shared by two questions after a prior role fold", async () => {
		const source = await add("David Wang", { identities: [role(), role()] });
		const keeper = await add("Ming Wang");
		const [left, right] = (await edit(source)).identities;
		expect.assert(left?.id && right?.id);
		const id = await card();
		const { reviewItemIds } = await confirm(id, source, [
			printed(left.id, "Chair"),
			printed(right.id, "Chair"),
		]);
		expect(reviewItemIds).toHaveLength(2);
		await mergeIdentities(ctx, source, left.id, right.id, actor);
		const questions = () =>
			ctx.db
				.selectFrom("review_item")
				.selectAll()
				.where("kind", "=", "title_history")
				.where("card_id", "=", id)
				.where("status", "=", "open")
				.execute();
		const both = await questions();
		expect(both).toHaveLength(2);
		const subject = reviewSubject.titleHistory(id, left.id);
		const original = both.find((q) => q.subject_key === subject);
		expect.assert(original);
		const payload = reviewPayload(original, "title_history");
		expect(payload).toMatchObject({
			added: [{ title: { latin: "Chair" } }],
			notOnCard: [{ title: { latin: "Lead" } }],
		});
		await merge(source, keeper);
		await undo(source);
		const open = await questions();
		expect(open).toHaveLength(1);
		const [survivor] = open;
		expect.assert(survivor);
		expect(survivor).toMatchObject({ id: original.id, person_id: source });
		expect(reviewPayload(survivor, "title_history")).toEqual(payload);
	});

	it("a pair displaced by a kept-separate answer reopens on its next pair when the other contact's merge is undone", async () => {
		const a = await add("David Wang"),
			b = await add("Ming Wang"),
			d = await add("Da Ming"),
			e = await add("Wang Ming"),
			f = await add("David W");
		const pair = async (left: string, right: string) => {
			const id = await openReviewItem(ctx.db, ctx.now().toISOString(), {
				kind: "duplicate_person",
				personId: left,
				subjectKey: reviewSubject.duplicatePair(left, right),
				payload: {
					scope: "pair",
					personIds: [left, right],
					reasons: ["email"],
					faceSimilarity: null,
				},
			});
			expect.assert(id);
			return id;
		};
		const id = await pair(a, d);
		const existing = await pair(f, e);
		await answerReviewItem(ctx, existing, { action: "different" }, actor);
		await merge(a, b);
		await merge(d, e);
		await undo(a);
		expect((await question(id)).subject_key).toBe(reviewSubject.duplicatePair(a, e));
		const newer = await merge(a, f);
		const closed = await question(id);
		expect(closed).toMatchObject({
			status: "dismissed",
			resolution_json: JSON.stringify({ replacementId: existing, mergeId: newer.mergeId }),
		});
		await undo(d);
		expect(await question(id)).toMatchObject({
			status: "open",
			subject_key: reviewSubject.duplicatePair(f, d),
			person_id: f,
			resolution_json: null,
		});
		expect((await question(existing)).status).toBe("dismissed");
	});
});

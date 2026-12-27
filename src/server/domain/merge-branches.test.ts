import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cardContact, draft, draftIdentity, relationship } from "../../../test/helpers/drafts.ts";
import { googleFixture } from "../../../test/helpers/google.ts";
import { renderTestCard } from "../../../test/helpers/images.ts";
import { contact, identity, person } from "../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { editFromDetail, type PersonEdit } from "../../shared/edit.ts";
import { mergeLimits } from "../../shared/merge-preview.ts";
import type { AppContext } from "../context.ts";
import { googleStatus, googleWorker, queueSend } from "../google/jobs.ts";
import { createCard, saveCardDraft } from "./cards.ts";
import { currentMerge } from "./changelog.ts";
import { confirmCard, resolveTitleHistory } from "./confirm.ts";
import {
	currentTitleHistory,
	mergeIdentities,
	mergePeople,
	undoMergeIdentities,
	undoMergePeople,
} from "./merge.ts";
import { getPerson, savePerson } from "./people.ts";
import { getReviewRow, reviewPayload } from "./review.ts";
import { answerReviewItem } from "./review-actions.ts";

const actor = "owner";
const company = { local: "範例科技", latin: "Example Technology" };
const lead = { local: "主任", latin: "Lead" };
const director = { local: "董事", latin: "Director" };

function add(ctx: AppContext, latin: string, extra: Partial<PersonEdit> = {}) {
	return savePerson(ctx, null, { edit: person({ latin }, extra), baseUpdatedAt: null }, actor);
}

describe("contact merge history", () => {
	let runtime: TestRuntime;
	let ctx: AppContext;

	beforeEach(async () => {
		runtime = await createTestRuntime({}, { now: () => new Date("2026-12-26T09:00:00Z") });
		ctx = runtime.ctx;
	});
	afterEach(async () => {
		await runtime.dispose();
	});

	it("starts a fresh note sequence on the visible text when an earlier snapshot is missing", async () => {
		const kept = await add(ctx, "David Wang", { note: "展場" });
		const first = await add(ctx, "王大明", { note: "業務部" });
		const next = await add(ctx, "D. Wang", { note: "理事" });
		const prior = await mergePeople(ctx, kept.id, first.id, actor);
		// No release or build on main writes a merge without its snapshot, but the column is
		// nullable, and such an entry cannot prove a contribution.
		await ctx.db
			.updateTable("change_log")
			.set({ after_json: null })
			.where("group_id", "=", prior.mergeId)
			.where("entity_type", "=", "merge")
			.execute();
		const result = await mergePeople(ctx, kept.id, next.id, actor);
		expect(result.noteSequence).toEqual({
			groupId: result.mergeId,
			base: "展場\n\n業務部",
			version: (await getPerson(ctx.db, kept.id)).updatedAt,
		});
		expect(result.fields.after.note).toBe("展場\n\n業務部\n\n理事");
		await undoMergePeople(ctx, next.id, actor, result.mergeId);
		expect((await getPerson(ctx.db, kept.id)).note).toBe("展場\n\n業務部");
	});

	it("skips a repeated note without breaking the sequence of distinct contributions", async () => {
		const kept = await add(ctx, "David Wang", { note: "展場" });
		const append = async (name: string, note: string) =>
			mergePeople(ctx, kept.id, (await add(ctx, name, { note })).id, actor);
		const first = await append("王大明", "業務部");
		const repeated = await append("D. Wang", "業務部");
		expect(repeated.noteSequence).toBeUndefined();
		const last = await append("David W.", "理事");
		expect(last.noteSequence).toMatchObject({ groupId: first.mergeId, base: "展場" });
		expect((await getPerson(ctx.db, kept.id)).note).toBe("展場\n\n業務部\n\n理事");
		await undoMergePeople(ctx, first.mergedId, actor, first.mergeId);
		expect((await getPerson(ctx.db, kept.id)).note).toBe("展場\n\n理事");
	});

	async function titleQuestion() {
		const source = await add(ctx, "王大明", { identities: [identity(company, [lead])] });
		const role = source.identities[0];
		expect.assert(role);
		const card = await createCard(ctx, { front: await renderTestCard() });
		await confirmCard(
			ctx,
			card.id,
			{
				draft: draft(source.name, [draftIdentity(company, [director], { identityId: role.id })]),
				personId: source.id,
				isSelf: false,
				baseUpdatedAt: source.updatedAt,
				faceIds: [],
				relationship: relationship(),
			},
			actor,
		);
		const row = await ctx.db
			.selectFrom("review_item")
			.selectAll()
			.where("kind", "=", "title_history")
			.where("card_id", "=", card.id)
			.executeTakeFirstOrThrow();
		const original = reviewPayload(row, "title_history");
		expect(original).toMatchObject({
			identityId: role.id,
			notOnCard: [{ title: lead }],
			added: [{ title: director }],
		});
		return { sourceId: source.id, cardId: card.id, row, original };
	}

	it("keeps the original card link without claiming the merge added it", async () => {
		const { sourceId, cardId, original } = await titleQuestion();
		const kept = await add(ctx, "David Wang", {
			identities: [identity(company, [lead, director])],
		});
		const target = kept.identities[0];
		expect.assert(target);
		// The editor keeps a card's links within one person's roles, but the table only keys the
		// pair, so the keeper's role may already show the card.
		await ctx.db
			.insertInto("card_identity")
			.values({ card_id: cardId, identity_id: target.id })
			.execute();
		const result = await mergePeople(ctx, kept.id, sourceId, actor);
		expect(result.cardLinks).toEqual([
			{
				cardId,
				fromIdentityId: original.identityId,
				toIdentityId: target.id,
				added: false,
			},
		]);
		expect(
			await ctx.db.selectFrom("card_identity").selectAll().where("card_id", "=", cardId).execute(),
		).toEqual([{ card_id: cardId, identity_id: target.id }]);
		expect((await getPerson(ctx.db, kept.id)).cards.map((c) => c.id)).toEqual([cardId]);
	});

	it("keeps an unmatched title reference and maps only the surviving twin after a keeper edit", async () => {
		const { sourceId, cardId, original } = await titleQuestion();
		const kept = await add(ctx, "David Wang", {
			identities: [identity(company, [lead, director])],
		});
		const target = kept.identities[0];
		const twin = target?.titles.find((t) => t.title.latin === director.latin);
		expect.assert(target && twin);
		await mergePeople(ctx, kept.id, sourceId, actor);
		const edit = editFromDetail(await getPerson(ctx.db, kept.id));
		const role = edit.identities[0];
		expect.assert(role);
		role.titles = role.titles.filter((t) => t.id === twin.id);
		await savePerson(ctx, kept.id, { edit, baseUpdatedAt: null }, actor);
		expect(await currentTitleHistory(ctx.db, kept.id, cardId, original)).toEqual({
			...original,
			identityId: target.id,
			added: [{ id: twin.id, title: director }],
		});
	});

	it("stops at the original role when its owner is independent again", async () => {
		const { sourceId, cardId, original } = await titleQuestion();
		const kept = await add(ctx, "David Wang", {
			identities: [identity(company, [lead, director])],
		});
		const result = await mergePeople(ctx, kept.id, sourceId, actor);
		expect((await currentTitleHistory(ctx.db, kept.id, cardId, original)).identityId).toBe(
			kept.identities[0]?.id,
		);
		await undoMergePeople(ctx, sourceId, actor, result.mergeId);
		expect(await currentTitleHistory(ctx.db, kept.id, cardId, original)).toEqual(original);
	});

	it("does not follow a role transfer recorded only for a different card", async () => {
		const { sourceId, cardId, original } = await titleQuestion();
		const other = await createCard(ctx, { front: await renderTestCard() });
		await confirmCard(
			ctx,
			other.id,
			{
				draft: draft({ local: "王大明" }, [
					draftIdentity(company, [lead, director], { identityId: original.identityId }),
				]),
				personId: sourceId,
				isSelf: false,
				baseUpdatedAt: null,
				faceIds: [],
				relationship: relationship(),
			},
			actor,
		);
		const edit = editFromDetail(await getPerson(ctx.db, sourceId));
		const role = edit.identities[0];
		expect.assert(role);
		role.cardIds = [other.id];
		await savePerson(ctx, sourceId, { edit, baseUpdatedAt: null }, actor);
		const kept = await add(ctx, "David Wang", {
			identities: [identity(company, [lead, director])],
		});
		const result = await mergePeople(ctx, kept.id, sourceId, actor);
		expect(result.cardLinks.map((link) => link.cardId)).toEqual([other.id]);
		expect(await currentTitleHistory(ctx.db, kept.id, cardId, original)).toEqual(original);
	});

	it("follows two recorded role folds when answering a pre-upgrade title question", async () => {
		const { sourceId, original, row } = await titleQuestion();
		const edit = editFromDetail(await getPerson(ctx.db, sourceId));
		edit.identities.push(identity(company, [lead]), identity(company, [lead, director]));
		const saved = await savePerson(ctx, sourceId, { edit, baseUpdatedAt: null }, actor);
		const [, middle, final] = saved.identities;
		expect.assert(middle && final);
		await mergeIdentities(ctx, sourceId, middle.id, original.identityId, actor);
		await mergeIdentities(ctx, sourceId, final.id, middle.id, actor);
		// Role folds before a39334d left the question pointing at the role printed on the card.
		// No release has role folds.
		await ctx.db
			.updateTable("review_item")
			.set({ payload_json: row.payload_json, subject_key: row.subject_key })
			.where("id", "=", row.id)
			.execute();
		await resolveTitleHistory(ctx, row.id, "card_is_newer", actor);
		expect(await getReviewRow(ctx.db, row.id)).toMatchObject({
			status: "resolved",
			resolution_json: JSON.stringify({ decision: "card_is_newer" }),
		});
		const [role] = (await getPerson(ctx.db, sourceId)).identities;
		expect(role?.id).toBe(final.id);
		expect(role?.titles).toHaveLength(2);
		expect(role?.titles).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ title: lead, isCurrent: false }),
				expect.objectContaining({ title: director, isCurrent: true }),
			]),
		);
	});

	it("restores both roles without touching unrelated questions when a legacy fold lacks review history", async () => {
		const { sourceId, row } = await titleQuestion();
		const edit = editFromDetail(await getPerson(ctx.db, sourceId));
		edit.identities.push(identity(company, [lead]), identity(company, [director]));
		const saved = await savePerson(ctx, sourceId, { edit, baseUpdatedAt: null }, actor);
		const [, kept, merged] = saved.identities;
		expect.assert(kept && merged);
		const fold = await mergeIdentities(ctx, sourceId, kept.id, merged.id, actor);
		const log = await currentMerge(ctx.db, merged.id, { personId: sourceId });
		expect.assert(log?.after_json);
		const record = JSON.parse(log.after_json);
		expect(record.reviewChanges).toEqual([]);
		// Role folds before a39334d recorded no review changes.
		delete record.reviewChanges;
		await ctx.db
			.updateTable("change_log")
			.set({ after_json: JSON.stringify(record) })
			.where("id", "=", log.id)
			.execute();
		await undoMergeIdentities(ctx, sourceId, merged.id, actor, fold.updatedAt, fold.mergeId);
		expect(editFromDetail(await getPerson(ctx.db, sourceId))).toEqual(editFromDetail(saved));
		expect(await getReviewRow(ctx.db, row.id)).toEqual(row);
		expect(await currentMerge(ctx.db, merged.id, { personId: sourceId })).toBeUndefined();
	});

	it("rejects a card candidate question as authority to merge two people", async () => {
		const email = "david.wang@example.com";
		const kept = await add(ctx, "David Wang", { contacts: [contact("email", email)] });
		const source = await add(ctx, "王大明");
		const card = await createCard(ctx, { front: await renderTestCard() });
		await saveCardDraft(
			ctx,
			card.id,
			draft(kept.name, [], { sharedContacts: [cardContact("email", email)] }),
		);
		const row = await ctx.db
			.selectFrom("review_item")
			.selectAll()
			.where("card_id", "=", card.id)
			.where("kind", "=", "duplicate_person")
			.executeTakeFirstOrThrow();
		expect(reviewPayload(row, "duplicate_person")).toMatchObject({
			scope: "card",
			candidates: [{ personId: kept.id }],
		});
		await expect(mergePeople(ctx, kept.id, source.id, actor, row)).rejects.toMatchObject({
			code: "bad_request",
			message: "Only a duplicate pair can be merged.",
		});
		expect(await getReviewRow(ctx.db, row.id)).toEqual(row);
		expect(await getPerson(ctx.db, source.id)).toEqual(source);
		expect(await getPerson(ctx.db, kept.id)).toEqual(kept);
	});

	it("rolls back an invalid calendar date without reporting an edit limit", async () => {
		const kept = await add(ctx, "David Wang");
		const source = await add(ctx, "王大明", {
			nextFollowupDate: "2026-02-29",
			identities: [identity(company, [director])],
		});
		await expect(mergePeople(ctx, kept.id, source.id, actor)).rejects.toMatchObject({
			code: "bad_request",
			message: "The merged contact cannot be saved in the editor.",
		});
		expect(await getPerson(ctx.db, kept.id)).toEqual(kept);
		expect(await getPerson(ctx.db, source.id)).toEqual(source);
		expect(await currentMerge(ctx.db, source.id, "merge")).toBeUndefined();
	});

	it("counts both newlines when the combined note is one character over the editor limit", async () => {
		const limit = mergeLimits.note;
		expect.assert(limit);
		const kept = await add(ctx, "David Wang", { note: "展".repeat(limit - 2) });
		const source = await add(ctx, "王大明", { note: "會" });
		await expect(mergePeople(ctx, kept.id, source.id, actor)).rejects.toMatchObject({
			code: "bad_request",
			details: { reason: "person_merge_limit", field: "note", limit },
		});
		expect(await getPerson(ctx.db, kept.id)).toEqual(kept);
		expect(await getPerson(ctx.db, source.id)).toEqual(source);
		expect(await currentMerge(ctx.db, source.id, "merge")).toBeUndefined();
	});
});

describe("Google questions at the time of a contact merge", () => {
	const fixture = googleFixture();

	async function send() {
		const { ctx } = fixture();
		const job = await queueSend(ctx);
		await googleWorker(ctx).idle();
		expect((await googleStatus(ctx)).last).toMatchObject({ jobId: job.id, failed: 0, error: null });
	}

	function link(personId: string) {
		return fixture()
			.ctx.db.selectFrom("google_link")
			.selectAll()
			.where("person_id", "=", personId)
			.executeTakeFirstOrThrow();
	}

	function question(personId: string, kind: "google_deleted" | "google_merged") {
		return fixture()
			.ctx.db.selectFrom("review_item")
			.selectAll()
			.where("person_id", "=", personId)
			.where("kind", "=", kind)
			.where("status", "=", "open")
			.executeTakeFirstOrThrow();
	}

	async function linkedPair() {
		const { ctx, connect, control } = fixture();
		await connect();
		const source = (await add(ctx, "David Wang")).id;
		const other = (await add(ctx, "王大明")).id;
		await send();
		return { ctx, google: control.google, source, other };
	}

	async function extraQuestion() {
		const pair = await linkedPair();
		const { ctx, source, other } = pair;
		await mergePeople(ctx, source, other, actor);
		await send();
		const row = await question(source, "google_merged");
		expect(reviewPayload(row, "google_merged")).toMatchObject({
			mergedId: other,
			linkedResourceName: (await link(other)).resource_name,
			deferred: false,
		});
		return { ...pair, row };
	}

	async function recreate(source: string) {
		const { ctx, control } = fixture();
		const { resource_name: resourceName } = await link(source);
		control.google.deleteContact(resourceName);
		await send();
		const row = await question(source, "google_deleted");
		expect(reviewPayload(row, "google_deleted")).toEqual({ resourceName });
		await answerReviewItem(
			ctx,
			row.id,
			{ action: "google_deleted", decision: "recreate", resourceName },
			actor,
		);
		return row;
	}

	async function expectStale(source: string, row: Awaited<ReturnType<typeof question>>) {
		const { ctx, control } = fixture();
		const kept = await add(ctx, "D. Wang");
		const before = await ctx.db
			.selectFrom("google_link")
			.selectAll()
			.orderBy("person_id")
			.execute();
		const start = control.requests.length;
		const result = await mergePeople(ctx, kept.id, source, actor);
		const dismissed = [{ id: row.id, kind: row.kind, deferred: false, fingerprint: null }];
		expect(result.dismissedGoogleReviews).toEqual(dismissed);
		const log = await currentMerge(ctx.db, source, "merge");
		expect.assert(log?.after_json);
		expect(JSON.parse(log.after_json).dismissedGoogleReviews).toEqual(dismissed);
		const closed = await getReviewRow(ctx.db, row.id);
		expect(closed).toEqual({
			...row,
			status: "dismissed",
			resolved_at: ctx.now().toISOString(),
			resolution_json: JSON.stringify({ keptId: kept.id }),
		});
		await undoMergePeople(ctx, source, actor, result.mergeId);
		expect(await getReviewRow(ctx.db, row.id)).toEqual(closed);
		expect(
			await ctx.db.selectFrom("google_link").selectAll().orderBy("person_id").execute(),
		).toEqual(before);
		expect(control.requests.slice(start)).toEqual([]);
	}

	it("does not restore an extra-contact question while its keeper awaits recreation", async () => {
		const { source, row, ctx } = await extraQuestion();
		await recreate(source);
		expect(
			await ctx.db
				.selectFrom("google_link")
				.select("person_id")
				.where("person_id", "=", source)
				.execute(),
		).toEqual([]);
		expect(await question(source, "google_merged")).toEqual(row);
		await expectStale(source, row);
	});

	it("does not revive a pre-upgrade deletion offer for a stopped extra contact", async () => {
		const { ctx, source, other, row, google } = await extraQuestion();
		// Sends before 16fdb72 (on main, never released) could leave a deletion offer open on a
		// stopped extra that is still live in Google.
		await ctx.db
			.updateTable("google_link")
			.set({ deleted_in_google: 1 })
			.where("person_id", "=", other)
			.execute();
		await expectStale(source, row);
		const stopped = await link(other);
		expect(stopped.deleted_in_google).toBe(1);
		expect(google.contacts.has(stopped.resource_name)).toBe(true);
	});

	it("does not restore a missing-contact question naming the previous Google resource", async () => {
		const { ctx, source, google } = await linkedPair();
		const old = await recreate(source);
		await send();
		const replacement = await link(source);
		expect(replacement.resource_name).not.toBe(reviewPayload(old, "google_deleted").resourceName);
		google.deleteContact(replacement.resource_name);
		await send();
		const current = await question(source, "google_deleted");
		expect(reviewPayload(current, "google_deleted")).toEqual({
			resourceName: replacement.resource_name,
		});
		// Reproduce an old question retained across a replacement, using the original Google payload.
		await ctx.db
			.updateTable("review_item")
			.set({ payload_json: old.payload_json })
			.where("id", "=", current.id)
			.execute();
		await expectStale(source, { ...current, payload_json: old.payload_json });
	});

	it("does not restore a shared-contact question after the peer handed its link to another person", async () => {
		const { ctx, source, other, google } = await linkedPair();
		const resourceName = (await link(source)).resource_name;
		const shared = (await link(other)).resource_name;
		google.fold(resourceName, shared);
		await send();
		const row = await question(source, "google_deleted");
		expect(reviewPayload(row, "google_deleted")).toEqual({
			resourceName,
			mergedWith: { personId: other, resourceName: shared },
		});
		const owner = await add(ctx, "David W.");
		await mergePeople(ctx, owner.id, other, actor);
		expect((await link(owner.id)).resource_name).toBe(shared);
		await expectStale(source, row);
	});
});

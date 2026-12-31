import { expect, it } from "vitest";
import {
	entityFixture,
	malformed,
	shapeError,
	snapshot,
	stoppedLink,
} from "../../../../test/helpers/entity-ids.ts";
import { editFromDetail } from "../../../shared/edit.ts";
import { reviewSubject } from "../../../shared/review.ts";
import { startDuplicateScan } from "../../domain/duplicate-scan.ts";
import { mergeIdentities, mergeOrganizations, mergePeople } from "../../domain/merge.ts";
import { getPerson } from "../../domain/people.ts";
import { openReviewItem } from "../../domain/review.ts";
import { writeSetting } from "../../domain/settings.ts";

const stale = "This undo was offered for a different merge.";
const roleMissing = "This role is no longer available. Reload the person.";

it("checks people on reads, updates, merges and undo", async () => {
	const { keeper, source, refuse, ctx } = await entityFixture();
	const path = `/people/${keeper.id}`;
	for (const id of malformed(source.id)) {
		const bad = `/people/${encodeURIComponent(id)}`;
		await refuse(bad, undefined, 404, "Person not found", "GET");
		await refuse(
			bad,
			{ edit: editFromDetail(source), baseUpdatedAt: source.updatedAt },
			404,
			"Person not found",
			"PUT",
		);
		for (const action of ["archive", "restore", "contacted", "tag-suggestions"])
			await refuse(`${bad}/${action}`, {}, 404, "Person not found");
		await refuse(
			`${bad}/merge`,
			{ mergedId: keeper.id },
			404,
			"Person not found",
			"POST",
			"person_missing",
		);
		await refuse(
			`${path}/merge`,
			{ mergedId: id },
			404,
			"Person not found",
			"POST",
			"person_missing",
		);
	}
	const merge = await mergePeople(ctx, keeper.id, source.id, "owner");
	for (const id of malformed(source.id))
		await refuse(
			`/people/${encodeURIComponent(id)}/unmerge`,
			{ mergeId: merge.mergeId },
			404,
			"Person not found",
			"POST",
			"person_missing",
		);
	for (const mergeId of malformed(merge.mergeId))
		await refuse(`/people/${source.id}/unmerge`, { mergeId }, 409, stale, "POST", "stale_merge");
});

it("checks role paths, merge targets and undo operations", async () => {
	const { keeper, role, other, refuse, ctx } = await entityFixture();
	const path = `/people/${keeper.id}/identities/`;
	const baseUpdatedAt = keeper.updatedAt;
	for (const id of malformed(other.id)) {
		await refuse(
			`${path}${encodeURIComponent(id)}/merge`,
			{ baseUpdatedAt, mergedId: role.id },
			409,
			roleMissing,
		);
		await refuse(`${path}${role.id}/merge`, { baseUpdatedAt, mergedId: id }, 409, roleMissing);
	}
	const merge = await mergeIdentities(ctx, keeper.id, role.id, other.id, "owner");
	expect.assert(merge.mergeId);
	const undo = {
		baseUpdatedAt: (await getPerson(ctx.db, keeper.id)).updatedAt,
		mergeId: merge.mergeId,
	};
	for (const id of malformed(other.id))
		await refuse(
			`${path}${encodeURIComponent(id)}/unmerge`,
			undo,
			409,
			"There is no role merge to undo for this person.",
		);
	for (const mergeId of malformed(merge.mergeId))
		await refuse(
			`${path}${other.id}/unmerge`,
			{ ...undo, mergeId },
			409,
			stale,
			"POST",
			"stale_merge",
		);
});

it("checks organization paths, merge targets and undo operations", async () => {
	const { org, secondOrg, refuse, ctx } = await entityFixture();
	const path = "/organizations/";
	for (const id of malformed(secondOrg.id)) {
		const bad = path + encodeURIComponent(id);
		await refuse(bad, undefined, 404, "Organisation not found", "GET");
		await refuse(bad, undefined, 404, "Organisation not found", "DELETE");
		await refuse(
			bad,
			{ ...org, note: "Changed", website: "", baseUpdatedAt: null },
			404,
			"Organisation not found",
			"PUT",
		);
		await refuse(`${bad}/merge`, { mergedId: org.id }, 404, "Organisation not found");
		await refuse(`${path}${org.id}/merge`, { mergedId: id }, 404, "Organisation not found");
	}
	const merge = await mergeOrganizations(ctx, org.id, secondOrg.id, "owner");
	for (const id of malformed(secondOrg.id))
		await refuse(
			`${path}${encodeURIComponent(id)}/unmerge`,
			{ mergeId: merge.mergeId },
			404,
			"Organisation not found",
		);
	for (const mergeId of malformed(merge.mergeId))
		await refuse(`${path}${secondOrg.id}/unmerge`, { mergeId }, 409, stale, "POST", "stale_merge");
});

it("checks tag paths and every person in bulk and suggestion requests", async () => {
	const { ctx, tag, secondTag, keeper, source, refuse } = await entityFixture();
	for (const id of malformed(tag.id)) {
		const path = `/tags/${encodeURIComponent(id)}`;
		await refuse(path, undefined, 404, "Tag not found", "DELETE");
		await refuse(path, { ...tag, base: null }, 404, "Tag not found", "PUT");
		await refuse(`${path}/merge`, { mergedId: secondTag.id }, 404, "Tag not found");
		await refuse(`/tags/${secondTag.id}/merge`, { mergedId: id }, 404, "Tag not found");
	}
	await refuse(
		"/tags/suggestions",
		{ personIds: [`${keeper.id}\0`] },
		"not_configured",
		"Suggesting tags needs an AI provider. Tags can be added by hand without one.",
		"POST",
	);
	await writeSetting(ctx.db, ctx.now().toISOString(), "ai", {
		provider: "openai",
		model: "",
		apiKeyEncrypted: null,
		baseUrl: null,
	});
	for (const id of malformed(keeper.id)) {
		const personIds = [source.id, id];
		await refuse("/tags/bulk", { tag, action: "add", personIds }, 404, "Person not found");
		await refuse("/tags/suggestions", { personIds }, 404, "Person not found");
	}
});

it("rejects malformed IDs for new rows and missing links in person edits", async () => {
	const { keeper, faceId, card, org, refuse } = await entityFixture(true);
	const edit = editFromDetail(keeper);
	const role = edit.identities[0];
	const contact = edit.contacts[0];
	const title = role?.titles[0];
	const work = role?.contacts[0];
	expect.assert(role?.id && contact?.id && title?.id && work?.id);
	const send = (message: string) =>
		refuse(`/people/${keeper.id}`, { edit, baseUpdatedAt: keeper.updatedAt }, 400, message, "PUT");
	for (const row of [role, contact, title, work]) {
		const original = row.id;
		expect.assert(original);
		for (const id of malformed(original)) {
			row.id = id;
			await send(shapeError);
			await refuse("/people", { edit, baseUpdatedAt: null }, 400, shapeError);
		}
		row.id = original;
	}
	for (const id of malformed(faceId)) {
		edit.avatarFaceId = id;
		await send("The chosen avatar is not a confirmed face of this person");
	}
	edit.avatarFaceId = null;
	for (const id of malformed(org.id)) {
		role.organizationId = id;
		await send("The chosen organisation does not exist");
	}
	role.organizationId = org.id;
	for (const id of malformed(card.id)) {
		role.cardIds = [id];
		await send("A linked card does not exist");
	}
});

it("keeps duplicate and Google questions open on invalid answers", async () => {
	const { ctx, db, keeper, source, pairQuestion, refuse } = await entityFixture();
	const item = await pairQuestion();
	for (const id of malformed(item)) {
		const path = `/review/${encodeURIComponent(id)}/answer`;
		await refuse(path, { action: "dismiss" }, 404, "Review item not found");
		await refuse(path, { action: "merge", keepPersonId: keeper.id }, 404, "Review item not found");
		await refuse(`/review?cursor=${encodeURIComponent(id)}`, undefined, 400, shapeError, "GET");
	}
	for (const id of malformed(keeper.id))
		await refuse(
			`/review/${item}/answer`,
			{ action: "merge", keepPersonId: id },
			404,
			"Person not found",
		);
	const resourceName = await stoppedLink(ctx, keeper.id);
	const other = await stoppedLink(ctx, source.id);
	const payload = { resourceName, mergedWith: { personId: source.id, resourceName: other } };
	const question = await openReviewItem(db, ctx.now().toISOString(), {
		kind: "google_deleted",
		personId: keeper.id,
		subjectKey: reviewSubject.googleDeleted(keeper.id),
		payload,
	});
	expect.assert(question);
	for (const personId of malformed(source.id))
		await refuse(
			`/review/${question}/answer`,
			{
				action: "google_deleted",
				decision: "stop",
				resourceName,
				mergedWith: { personId, resourceName: other },
			},
			409,
			"The contact changed. Review both values again.",
		);
});

it("matches nobody for a malformed required people filter", async () => {
	const { org, tag, secondTag, client, db } = await entityFixture();
	const before = await snapshot(db);
	for (const [key, value] of [
		["organizationId", org.id],
		["tagIds", tag.id],
	] as const) {
		for (const id of malformed(value)) {
			const query = new URLSearchParams({ [key]: key === "tagIds" ? `${secondTag.id},${id}` : id });
			const response = await client.request(`/api/people?${query}`);
			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({ items: [], groups: [], nextCursor: null, total: 0 });
		}
	}
	expect(await snapshot(db)).toEqual(before);
});

// Spaces around a comma and a blank entry were never IDs, so they do not narrow the list.
it("reads blank entries and spaces in a tag list as before", async () => {
	const { keeper, tag, secondTag, client } = await entityFixture();
	const ids = async (query: string) => {
		const response = await client.request(`/api/people${query}`);
		expect(response.status).toBe(200);
		const { items } = (await response.json()) as { items: { id: string }[] };
		return items.map(({ id }) => id).sort();
	};
	const everyone = await ids("");
	expect(everyone.length).toBeGreaterThan(1);
	expect(await ids("?tagIds=")).toEqual(everyone);
	expect(await ids(`?tagIds=${tag.id},%20${secondTag.id},`)).toEqual([keeper.id]);
});

it("checks duplicate scan job query and cancellation IDs", async () => {
	const { ctx, refuse } = await entityFixture();
	const job = await startDuplicateScan(ctx);
	for (const id of malformed(job.id)) {
		const path = "/people/duplicates/scan";
		await refuse(`${path}?id=${encodeURIComponent(id)}`, undefined, 404, "Job not found", "GET");
		await refuse(`${path}/${encodeURIComponent(id)}/cancel`, {}, 404, "Job not found");
	}
});

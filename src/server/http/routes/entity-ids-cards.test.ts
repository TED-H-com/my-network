import { expect, it } from "vitest";
import { relationship } from "../../../../test/helpers/drafts.ts";
import {
	entityFixture,
	malformed,
	shapeError,
	snapshot,
} from "../../../../test/helpers/entity-ids.ts";
import { ScriptedFaceEngine } from "../../../../test/helpers/faces.ts";
import { newId } from "../../../shared/ids.ts";
import { confirmCard } from "../../domain/confirm.ts";

it("checks draft and base IDs before saving, previewing or confirming", async () => {
	const { card, keeper, role, org, faceId, confirm, refuse } = await entityFixture();
	const path = `/cards/${card.id}`;
	const { draft } = confirm;
	const block = draft.identities[0];
	expect.assert(block);
	for (const [field, original, message] of [
		["organizationId", org.id, "The chosen organisation does not exist"],
		["identityId", role.id, "A role in the draft is linked to a role this person does not have"],
	] as const) {
		for (const id of malformed(original)) {
			const invalid = { ...draft, identities: [{ ...block, [field]: id }] };
			await refuse(`${path}/draft`, { draft: invalid }, 400, shapeError, "PUT");
			await refuse(`${path}/draft`, { draft, base: invalid }, 400, shapeError, "PUT");
			await refuse(
				`${path}/preview`,
				{ ...confirm, draft: invalid, autoLink: false },
				400,
				message,
			);
			await refuse(`${path}/confirm`, { ...confirm, draft: invalid }, 400, message);
		}
	}
	for (const id of malformed(keeper.id))
		await refuse(
			`${path}/preview`,
			{ ...confirm, personId: id, autoLink: true },
			404,
			"Person not found",
		);
	for (const id of malformed(faceId))
		await refuse(
			`${path}/confirm`,
			{ ...confirm, faceIds: [faceId, id] },
			400,
			"A chosen face does not come from this card's photos",
		);
});

it("checks introducers on capture, relationship edits and confirmation", async () => {
	const { card, source, front, confirm, refuse } = await entityFixture();
	const path = `/cards/${card.id}`;
	for (const id of malformed(source.id)) {
		const invalid = relationship({ introducerPersonId: id });
		const upload = new FormData();
		upload.set("front", new File([front], "card.png"));
		upload.set("relationship", JSON.stringify(invalid));
		const missing = "The introducer does not exist";
		await refuse("/cards", upload, 400, missing);
		await refuse(`${path}/relationship`, invalid, 400, missing, "PUT");
		await refuse(
			`${path}/relationship`,
			{ ...relationship({ note: "Change" }), base: invalid },
			409,
			"The relationship changed since you opened it.",
			"PUT",
		);
		await refuse(`${path}/confirm`, { ...confirm, relationship: invalid }, 400, missing);
	}
});

it("checks card paths and cursors before reading, detaching or deleting", async () => {
	const { db, ctx, client, keeper, card, confirm, refuse } = await entityFixture();
	await confirmCard(ctx, card.id, confirm, "owner");
	for (const id of malformed(card.id)) {
		const path = `/cards/${encodeURIComponent(id)}`;
		for (const suffix of ["", "/faces", "/candidates"])
			await refuse(path + suffix, undefined, 404, "Card not found", "GET");
		await refuse(`${path}/detach`, { removeAdded: false }, 404, "Card not found");
		await refuse(path, undefined, 404, "Card not found", "DELETE");
		await refuse(`/cards?cursor=${encodeURIComponent(id)}`, undefined, 400, shapeError, "GET");
	}
	const before = await snapshot(db);
	for (const id of malformed(keeper.id)) {
		const response = await client.request(`/api/cards?personId=${encodeURIComponent(id)}`);
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ items: [], nextCursor: null });
	}
	expect(await snapshot(db)).toEqual(before);
});

it("checks photo, face, avatar owner and face question paths", async () => {
	const { keeper, faceId, photoId, refuse, faceQuestion } = await entityFixture();
	const item = await faceQuestion();
	for (const id of malformed(photoId)) {
		const path = `/photos/${encodeURIComponent(id)}`;
		await refuse(path, undefined, 404, "Photo not found", "GET");
		await refuse(path, undefined, 404, "Photo not found", "DELETE");
	}
	for (const id of malformed(faceId)) {
		const path = `/faces/${encodeURIComponent(id)}`;
		await refuse(`${path}/assign`, { personId: keeper.id }, 404, "Face not found");
		await refuse(`${path}/reject`, { personIds: [keeper.id] }, 404, "Face not found");
		await refuse(`${path}/unassign`, {}, 404, "Face not found");
		await refuse(
			`${path}/unmatched`,
			undefined,
			"not_configured",
			"Face models are not loaded",
			"DELETE",
		);
	}
	for (const id of malformed(keeper.id))
		await refuse(
			`/people/${encodeURIComponent(id)}/avatar`,
			{ faceId: null },
			404,
			"Person not found",
			"PUT",
		);
	for (const id of malformed(item))
		await refuse(
			`/review/${encodeURIComponent(id)}/answer`,
			{ action: "assign_face", personId: keeper.id },
			404,
			"Review item not found",
		);
});

it("treats missing unmatched faces as stale removals when models are loaded", async () => {
	const { faceId, refuse } = await entityFixture(true, new ScriptedFaceEngine());
	for (const id of [newId(), ...malformed(faceId)])
		await refuse(
			`/faces/${encodeURIComponent(id)}/unmatched`,
			undefined,
			409,
			"This face is no longer unmatched",
			"DELETE",
		);
});

it("checks IDs before editing card sides, drafts, relationships and status", async () => {
	const { card, confirm, front, keeper, refuse } = await entityFixture();
	for (const id of malformed(card.id)) {
		const path = `/cards/${encodeURIComponent(id)}`;
		const upload = new FormData();
		upload.set("image", new File([front], "front.png"));
		for (const [suffix, method, body] of [
			["/sides/front", "PUT", upload],
			["/sides/back", "DELETE", undefined],
			["/sides/front/adjust", "POST", { quad: null, rotation: 90 }],
			["/draft", "DELETE", undefined],
			["/draft", "PUT", { draft: confirm.draft }],
			["/relationship", "PUT", relationship()],
			["/reprocess", "POST", {}],
			["/archive", "POST", {}],
			["/restore", "POST", {}],
			["/preview", "POST", { ...confirm, autoLink: false }],
			["/confirm", "POST", confirm],
		] as const)
			await refuse(`${path}${suffix}`, body, 404, "Card not found", method);
	}
	for (const id of malformed(keeper.id)) {
		const upload = new FormData();
		upload.set("photo", new File([front], "photo.png"));
		await refuse(`/people/${encodeURIComponent(id)}/photos`, upload, 404, "Person not found");
	}
});

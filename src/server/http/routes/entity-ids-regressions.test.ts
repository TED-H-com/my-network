import { expect, it } from "vitest";
import { relationship } from "../../../../test/helpers/drafts.ts";
import {
	entityFixture,
	malformed,
	shapeError,
	stoppedLink,
	undonePair,
} from "../../../../test/helpers/entity-ids.ts";
import { readSetting, writeSetting } from "../../domain/settings.ts";

for (const target of ["keeper", "source"] as const) {
	it.each([false, true])(
		`refuses permanent deletion of the ${target} after undo with deleteCards=%s`,
		async (deleteCards) => {
			const fixture = await undonePair();
			for (const id of malformed(fixture[target].id)) {
				await fixture.refuse(
					`/people/${encodeURIComponent(id)}`,
					{ deleteCards },
					404,
					"Person not found",
					"DELETE",
				);
			}
		},
	);
}

it.each(["confirmPerson", "confirmPersonSelf", "confirmBlank"])(
	"%s leaves the draft and assignment untouched",
	async (scenario) => {
		const { keeper, source, card, confirm, refuse, ctx } = await entityFixture();
		await stoppedLink(ctx, keeper.id);
		const blank = scenario === "confirmBlank";
		if (blank) confirm.draft.identities = [];
		for (const id of malformed(blank ? card.id : keeper.id)) {
			const target = blank ? encodeURIComponent(id) : card.id;
			const introducerPersonId = scenario === "confirmPersonSelf" ? keeper.id : source.id;
			await refuse(
				`/cards/${target}/confirm`,
				{
					...confirm,
					personId: blank ? keeper.id : id,
					relationship: relationship({ introducerPersonId }),
				},
				404,
				blank ? "Card not found" : "Person not found",
			);
		}
	},
);

it("reviewFacePerson keeps the face question open", async () => {
	const { keeper, faceQuestion, refuse, ctx } = await entityFixture();
	await stoppedLink(ctx, keeper.id);
	const question = await faceQuestion();
	for (const personId of malformed(keeper.id))
		await refuse(
			`/review/${question}/answer`,
			{ action: "assign_face", personId },
			404,
			"Person not found",
		);
});

it.each(["assignPerson", "reassignPerson"])(
	"%s preserves the face, question and history",
	async (scenario) => {
		const { keeper, faceId, faceQuestion, refuse, ctx } = await entityFixture(
			scenario === "reassignPerson",
		);
		await stoppedLink(ctx, keeper.id);
		await faceQuestion();
		for (const personId of [...malformed(keeper.id), ` ${keeper.id}`])
			await refuse(`/faces/${faceId}/assign`, { personId }, 404, "Person not found");
	},
);

it("rejectAssigned cannot reject the confirmed person", async () => {
	const { keeper, source, faceId, faceQuestion, refuse, ctx } = await entityFixture(true);
	await stoppedLink(ctx, keeper.id);
	await faceQuestion();
	for (const id of malformed(keeper.id)) {
		await refuse(`/faces/${faceId}/reject`, { personIds: [id] }, 404, "Person not found");
		await refuse(
			`/faces/${faceId}/reject`,
			{ personIds: [source.id, id] },
			404,
			"Person not found",
		);
		await refuse(
			`/faces/${faceId}/unassign`,
			{ rejectPersonId: id },
			409,
			"This face is no longer confirmed as that person",
		);
	}
});

it("avatar preserves the portrait and change log", async () => {
	const { keeper, faceId, faceQuestion, refuse, ctx } = await entityFixture(true);
	await stoppedLink(ctx, keeper.id);
	await faceQuestion();
	for (const id of malformed(faceId))
		await refuse(`/people/${keeper.id}/avatar`, { faceId: id }, 404, "Face not found", "PUT");
});

it("googleTags rejects malformed selections and bases without saving", async () => {
	const { keeper, ctx, tag, secondTag, refuse } = await entityFixture();
	await stoppedLink(ctx, keeper.id);
	for (const id of malformed(tag.id)) {
		const options = { daily: false, tagIds: [secondTag.id, id] };
		await refuse("/google/options", { ...options, base: null }, 400, shapeError, "PUT");
		await refuse(
			"/google/options",
			{ daily: true, tagIds: null, base: options },
			400,
			shapeError,
			"PUT",
		);
	}
});

it("keeps previously saved Google selections when validating a new request", async () => {
	const { ctx, db, refuse } = await entityFixture();
	const stored = { tagIds: ["legacy"], daily: false };
	await writeSetting(db, ctx.now().toISOString(), "googleOptions", stored);
	await refuse(
		"/google/options",
		{ tagIds: null, daily: true, base: stored },
		400,
		shapeError,
		"PUT",
	);
	expect(await readSetting(db, "googleOptions")).toEqual(stored);
});

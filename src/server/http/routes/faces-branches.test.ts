import { expect, it } from "vitest";
import {
	embedding,
	insertFace,
	insertPhoto,
	ScriptedFaceEngine,
} from "../../../../test/helpers/faces.ts";
import { signedInApp } from "../../../../test/helpers/http.ts";
import { renderTestCard } from "../../../../test/helpers/images.ts";
import { person } from "../../../../test/helpers/people.ts";
import { createTestRuntime } from "../../../../test/helpers/runtime.ts";
import type { ServerEvent } from "../../../shared/api.ts";
import { reviewSubject } from "../../../shared/review.ts";
import { createCard, refreshCardCandidates } from "../../domain/cards.ts";
import { savePerson } from "../../domain/people.ts";

it.for(["photo", "unmatched face"])(
	"withdraws a draft's duplicate question after deleting its %s",
	async (kind, { onTestFinished }) => {
		const engine = new ScriptedFaceEngine();
		const runtime = await createTestRuntime({}, { faces: engine });
		onTestFinished(() => runtime.dispose());
		const { ctx } = runtime;
		const { request } = await signedInApp(runtime);
		const { id: personId } = await savePerson(
			ctx,
			null,
			{ edit: person({ local: "王大明" }), baseUpdatedAt: null },
			"owner",
		);
		const { id: cardId } = await createCard(ctx, { front: await renderTestCard() });
		const photoId = await insertPhoto(ctx, { cardId });
		const vector = embedding({ 0: 1 });
		await insertFace(ctx, vector, { personId });
		const faceId = await insertFace(ctx, vector, {
			photoId,
			personId: kind === "photo" ? null : personId,
		});
		const candidates = await refreshCardCandidates(ctx, cardId);
		expect(candidates).toMatchObject([{ personId, reasons: ["face"], faceSimilarity: 1 }]);
		const question = () =>
			ctx.db
				.selectFrom("review_item")
				.selectAll()
				.where("subject_key", "=", reviewSubject.duplicateCard(cardId))
				.executeTakeFirstOrThrow();
		const open = await question();
		expect(open.status).toBe("open");
		expect(JSON.parse(open.payload_json)).toEqual({ scope: "card", candidates });
		if (kind !== "photo") {
			// A new scan missed this confirmation, leaving the old question until the next refresh.
			engine.model = "second";
			await ctx.db
				.updateTable("person_photo")
				.set({ faces_model: engine.model })
				.where("id", "=", photoId)
				.execute();
		}
		const events: ServerEvent[] = [];
		const stop = ctx.events.subscribe((event) => events.push(event));
		const response = await request(
			kind === "photo" ? `/api/photos/${photoId}` : `/api/faces/${faceId}/unmatched`,
			{ method: "DELETE" },
		);
		stop();
		expect(response.status).toBe(204);
		expect(response.headers.get("Cache-Control")).toBe("no-store");
		expect(await response.text()).toBe("");
		expect(await question()).toMatchObject({
			id: open.id,
			status: "dismissed",
			resolution_json: JSON.stringify({ reason: "no_candidates" }),
		});
		expect(events).toContainEqual({ type: "card", cardId });
		expect(events.filter((event) => event.type === "person")).toEqual(
			kind === "photo" ? [] : [{ type: "person", personId }],
		);
		expect(await ctx.db.selectFrom("face").select("id").where("id", "=", faceId).execute()).toEqual(
			[],
		);
	},
);

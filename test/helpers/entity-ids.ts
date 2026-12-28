import { expect, onTestFinished } from "vitest";
import type { AppContext } from "../../src/server/context.ts";
import type { Database, Db } from "../../src/server/db/schema.ts";
import { createCard } from "../../src/server/domain/cards.ts";
import { confirmCard } from "../../src/server/domain/confirm.ts";
import { mergePeople, undoMergePeople } from "../../src/server/domain/merge.ts";
import { savePerson } from "../../src/server/domain/people.ts";
import { openReviewItem } from "../../src/server/domain/review.ts";
import { reviewSubject } from "../../src/shared/review.ts";
import { draft, draftIdentity, relationship } from "./drafts.ts";
import { embedding, insertFace, insertPhoto } from "./faces.ts";
import { signedInApp } from "./http.ts";
import { renderTestCard } from "./images.ts";
import { person, wangDaming } from "./people.ts";
import { createTestRuntime } from "./runtime.ts";

export const malformed = (id: string) => [`${id}\0`, "not-a-uuid"];

// Compare every column, including embedded merge snapshots, without relying on SQL row order.
const tables: (keyof Database)[] = [
	"person",
	"identity",
	"organization",
	"identity_title",
	"contact_point",
	"tag",
	"person_tag",
	"card",
	"card_image",
	"card_identity",
	"qr_payload",
	"capture_key",
	"person_photo",
	"blob",
	"face",
	"face_rejection",
	"review_item",
	"change_log",
	"google_link",
	"google_import",
	"setting",
	"job",
	"api_token",
	"session",
	"auth_secret",
	"ai_usage",
];
export async function snapshot(db: Db) {
	const rows = new Map<string, string[]>();
	for (const table of tables) {
		const records = await db.selectFrom(table).selectAll().execute();
		rows.set(table, records.map((row) => JSON.stringify(row)).sort());
	}
	return rows;
}

export async function stoppedLink(ctx: AppContext, personId: string) {
	const resourceName = `people/${personId}`;
	await ctx.db
		.insertInto("google_link")
		.values({
			person_id: personId,
			resource_name: resourceName,
			etag: "v1",
			deleted_in_google: 1,
			keep_after_merge: 0,
			last_synced_at: ctx.now().toISOString(),
			last_error: "",
			baseline_json: "{}",
		})
		.execute();
	return resourceName;
}

export async function entityFixture(assigned = false, faces: AppContext["faces"] = null) {
	const runtime = await createTestRuntime({}, { faces });
	onTestFinished(() => runtime.dispose());
	const { ctx } = runtime;
	const { db } = ctx;
	const client = await signedInApp(runtime);
	const at = ctx.now().toISOString();
	const keeper = await savePerson(
		ctx,
		null,
		{ edit: { ...wangDaming(), note: "Keeper notes" }, baseUpdatedAt: null },
		"owner",
	);
	const source = await savePerson(
		ctx,
		null,
		{ edit: person({ latin: "Lee" }, { note: "Source notes" }), baseUpdatedAt: null },
		"owner",
	);
	const [role, other] = keeper.identities;
	const [tag, secondTag] = keeper.tags;
	expect.assert(role?.organization && other?.organization && tag && secondTag);
	const front = await renderTestCard();
	const card = await createCard(ctx, { front });
	const photoId = await insertPhoto(ctx, { cardId: card.id });
	const faceId = await insertFace(ctx, embedding({ 0: 1 }), {
		photoId,
		personId: assigned ? keeper.id : null,
	});
	const confirm = {
		draft: draft(keeper.name, [draftIdentity({ latin: "Company" }, [{ latin: "Owner" }])]),
		personId: keeper.id,
		baseUpdatedAt: keeper.updatedAt,
		isSelf: false,
		relationship: relationship(),
		faceIds: [faceId],
	};
	async function pairQuestion() {
		const id = await openReviewItem(
			db,
			at,
			{
				kind: "duplicate_person",
				subjectKey: reviewSubject.duplicatePair(keeper.id, source.id),
				payload: {
					scope: "pair",
					personIds: [keeper.id, source.id],
					reasons: ["name"],
					faceSimilarity: null,
				},
			},
			{ reopen: true },
		);
		expect.assert(id);
		return id;
	}
	async function faceQuestion() {
		const id = await openReviewItem(db, at, {
			kind: "face_match",
			subjectKey: reviewSubject.faceMatch(faceId),
			payload: { faceId, candidates: [{ personId: keeper.id, similarity: 0.9 }] },
		});
		expect.assert(id);
		return id;
	}
	async function refuse(
		path: string,
		body: unknown,
		status: 400 | 404 | 409 | "not_configured",
		message: string,
		method = "POST",
		reason?: "stale_merge" | "person_missing",
	) {
		const before = await snapshot(db);
		const response = await client.request(`/api${path}`, {
			method,
			...(body === undefined
				? {}
				: { body: body instanceof FormData ? body : JSON.stringify(body) }),
		});
		const code =
			status === "not_configured"
				? status
				: { 400: "bad_request", 404: "not_found", 409: "conflict" }[status];
		expect(response.status, path).toBe(status === "not_configured" ? 409 : status);
		const error = {
			code,
			message,
			...(reason ? { details: { reason } } : {}),
		};
		expect(await response.json(), path).toMatchObject({ error });
		expect(await snapshot(db), path).toEqual(before);
	}
	return {
		ctx,
		db,
		client,
		keeper,
		source,
		role,
		other,
		org: role.organization,
		secondOrg: other.organization,
		tag,
		secondTag,
		card,
		front,
		photoId,
		faceId,
		confirm,
		pairQuestion,
		faceQuestion,
		refuse,
	};
}

export async function undonePair() {
	const fixture = await entityFixture();
	const { ctx, keeper, source, card, confirm, pairQuestion } = fixture;
	await confirmCard(ctx, card.id, confirm, "owner");
	const merged = await mergePeople(ctx, keeper.id, source.id, "owner");
	await undoMergePeople(ctx, source.id, "owner", merged.mergeId);
	await pairQuestion();
	await stoppedLink(ctx, keeper.id);
	await stoppedLink(ctx, source.id);
	return fixture;
}

export const shapeError = "The request does not have the expected shape";

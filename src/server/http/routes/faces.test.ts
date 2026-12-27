import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { seedCalibration } from "../../../../test/helpers/calibration.ts";
import { relationship, wangFirstCard } from "../../../../test/helpers/drafts.ts";
import {
	embedding,
	frontCrop,
	insertFace,
	insertPhoto,
	photoBytes,
	ScriptedFaceEngine,
} from "../../../../test/helpers/faces.ts";
import { signedInApp, type TestClient } from "../../../../test/helpers/http.ts";
import { renderTestCard } from "../../../../test/helpers/images.ts";
import { person } from "../../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../../test/helpers/runtime.ts";
import {
	calibrationJobSchema,
	cardCandidateListSchema,
	cardFacesSchema,
	faceSearchResultSchema,
	faceStatusSchema,
	photoResultSchema,
	settingsSchema,
	unmatchedFaceSchema,
} from "../../../shared/api.ts";
import { personPhotoSchema } from "../../../shared/model.ts";
import { createApiToken } from "../../auth/tokens.ts";
import { createCard } from "../../domain/cards.ts";
import { confirmCard } from "../../domain/confirm.ts";
import {
	detectCardImageFaces,
	getCardFaces,
	matchFace,
	scanPersonPhoto,
} from "../../domain/faces.ts";
import { getPerson, savePerson } from "../../domain/people.ts";
import { createCardWork } from "../../domain/pipeline.ts";

async function photoForm(): Promise<FormData> {
	const form = new FormData();
	form.set(
		"photo",
		new Blob([new Uint8Array(await photoBytes())], { type: "image/jpeg" }),
		"portrait.jpg",
	);
	return form;
}

function json(body: unknown, method = "POST"): RequestInit {
	return { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
}

const findPath = "/api/people/find-by-face";
const vector = embedding({ 0: 1 });

describe("face and photo HTTP API", () => {
	let engine: ScriptedFaceEngine;
	let runtime: TestRuntime;
	let client: TestClient;
	let personId: string;
	beforeEach(async () => {
		engine = new ScriptedFaceEngine();
		runtime = await createTestRuntime({}, { faces: engine });
		client = await signedInApp(runtime);
		personId = (
			await savePerson(
				runtime.ctx,
				null,
				{
					edit: person({ local: "王大明" }),
					baseUpdatedAt: null,
				},
				"owner",
			)
		).id;
	});
	afterEach(async () => {
		await runtime.dispose();
	});

	async function token(scope: "read" | "write") {
		const { ctx } = runtime;
		const result = await createApiToken(ctx.db, ctx.now().toISOString(), { name: scope, scope });
		return { Authorization: `Bearer ${result.token}` };
	}

	it("restricts calibration controls to the owner and lets read tokens inspect the report", async () => {
		const { ctx } = runtime;
		const base = "/api/settings/face-models/calibration";
		const read = await token("read");
		const write = await token("write");
		const start = async () => {
			const response = await client.request(base, { method: "POST" });
			expect(response.status).toBe(202);
			return calibrationJobSchema.parse(await response.json());
		};
		expect((await client.anonymous(base, { method: "POST", headers: write })).status).toBe(403);
		const first = await start();
		expect((await start()).id).toBe(first.id);
		const path = `${base}/${first.id}`;
		expect((await client.anonymous(path, { method: "DELETE", headers: write })).status).toBe(403);
		expect(await (await client.request(path, { method: "DELETE" })).json()).toMatchObject({
			status: "cancelled",
		});
		await seedCalibration(ctx);
		const job = await start();
		await createCardWork(ctx).idle();
		const result = await client.anonymous(`${base}/${job.id}`, { headers: read });
		expect(result.status).toBe(200);
		expect(calibrationJobSchema.parse(await result.json())).toMatchObject({
			status: "done",
			progress: 1,
			report: { suggestion: { suggestThreshold: 0.5, strongThreshold: 0.56 } },
		});
		expect(
			settingsSchema.parse(await (await client.request("/api/settings")).json()).face
				.suggestThreshold,
		).toBe(0.363);
	});

	it("files a single face, returns its photo, sets and clears the avatar and protects deletion", async () => {
		const write = await token("write");
		engine.next({ vector });
		const upload = await client.anonymous(`/api/people/${personId}/photos`, {
			method: "POST",
			headers: write,
			body: await photoForm(),
		});
		expect(upload.status).toBe(201);
		const { photo, suggestions } = photoResultSchema.parse(await upload.json());
		expect(photo).toMatchObject({ personId, faces: [{ personId, source: "person_photo" }] });
		expect(suggestions).toEqual([]);
		const faceId = photo.faces[0]?.id;
		const path = `/api/photos/${photo.id}`;
		expect(personPhotoSchema.parse(await (await client.request(path)).json())).toEqual(photo);
		for (const choice of [faceId, null, faceId]) {
			const response = await client.request(
				`/api/people/${personId}/avatar`,
				json({ faceId: choice }, "PUT"),
			);
			expect(response.status).toBe(204);
			expect((await getPerson(runtime.ctx.db, personId)).avatarFaceId).toBe(choice);
		}
		const changes = await runtime.ctx.db
			.selectFrom("change_log")
			.select("actor")
			.where("action", "=", "assign")
			.execute();
		expect(changes).toEqual([{ actor: "token:write" }]);
		expect((await client.anonymous(path, { method: "DELETE", headers: write })).status).toBe(403);
		expect((await client.request(path, { method: "DELETE" })).status).toBe(204);
		expect((await client.request(path)).status).toBe(404);
		expect(await getPerson(runtime.ctx.db, personId)).toMatchObject({
			avatarFaceId: null,
			photos: [],
			faces: [],
		});
	});

	it("reports confirmed face counts, lists missed crops and lets only the owner remove them", async () => {
		const { ctx } = runtime;
		const write = await token("write");
		engine.next({ vector });
		const upload = await client.request(`/api/people/${personId}/photos`, {
			method: "POST",
			body: await photoForm(),
		});
		const { photo } = photoResultSchema.parse(await upload.json());
		const old = await ctx.db
			.selectFrom("face")
			.selectAll()
			.where("person_photo_id", "=", photo.id)
			.executeTakeFirstOrThrow();
		const base = "/api/settings/face-models";
		const list = `${base}/unmatched`;
		const path = `/api/faces/${old.id}/unmatched`;
		const counts = async () =>
			faceStatusSchema.parse(await (await client.request(base)).json()).confirmed;
		const remove = async () => client.request(path, { method: "DELETE" });
		expect(await counts()).toEqual({ current: 1, pending: 0, unmatched: 0 });
		expect((await remove()).status).toBe(409);
		await client.request(`/api/people/${personId}/avatar`, json({ faceId: old.id }, "PUT"));
		engine.model = "v2";
		expect(await counts()).toEqual({ current: 0, pending: 1, unmatched: 0 });
		expect((await remove()).status).toBe(409);
		// A single new face elsewhere must not inherit the missed confirmation.
		engine.next({ vector, x: 24 });
		const { faceIds } = await scanPersonPhoto(ctx, photo.id, "job");
		expect(faceIds).toHaveLength(1);
		expect(
			await ctx.db.selectFrom("face").selectAll().where("id", "=", old.id).executeTakeFirst(),
		).toEqual(old);
		expect(await counts()).toEqual({ current: 0, pending: 0, unmatched: 1 });
		expect(
			settingsSchema.parse(await (await client.request("/api/settings")).json()).faceModels
				.confirmed,
		).toEqual(await counts());
		expect((await client.anonymous(list, { headers: write })).status).toBe(403);
		expect((await client.anonymous(path, { method: "DELETE", headers: write })).status).toBe(403);
		expect(
			unmatchedFaceSchema.array().parse(await (await client.request(list)).json()),
		).toMatchObject([
			{ faceId: old.id, personId, name: { local: "王大明" }, cropSha: old.crop_sha },
		]);
		expect((await remove()).status).toBe(204);
		expect(await counts()).toEqual({ current: 0, pending: 0, unmatched: 0 });
		expect(await (await client.request(list)).json()).toEqual([]);
		expect(await getPerson(ctx.db, personId)).toMatchObject({
			avatarFaceId: null,
			photos: [{ id: photo.id, faces: [{ id: faceIds[0], personId: null }] }],
		});
		expect(
			await ctx.db
				.selectFrom("change_log")
				.select("actor")
				.where("action", "=", "delete_unmatched")
				.execute(),
		).toEqual([{ actor: "owner" }]);
	});

	it("offers matches in a group photo and lets the owner confirm and release one face", async () => {
		const known = await insertFace(runtime.ctx, vector, { personId });
		engine.next({ vector }, { vector: embedding({ 1: 1 }) });
		const response = await client.request(`/api/people/${personId}/photos`, {
			method: "POST",
			body: await photoForm(),
		});
		const { photo, suggestions } = photoResultSchema.parse(await response.json());
		const face = photo.faces[0];
		if (face === undefined) throw new Error("Expected the first face");
		expect(photo.faces.map((entry) => entry.personId)).toEqual([null, null]);
		expect(suggestions).toEqual([
			{ faceId: face.id, candidates: [{ personId, similarity: 1, faceId: known }] },
		]);
		const path = `/api/faces/${face.id}`;
		const photoPeople = async () =>
			personPhotoSchema
				.parse(await (await client.request(`/api/photos/${photo.id}`)).json())
				.faces.map((entry) => entry.personId);
		expect(
			(await client.request(`/api/people/${personId}/avatar`, json({ faceId: face.id }, "PUT")))
				.status,
		).toBe(400);
		expect((await client.request(`${path}/assign`, json({ personId }))).status).toBe(204);
		expect(await photoPeople()).toEqual([personId, null]);
		expect((await client.request(`${path}/reject`, json({ personIds: [personId] }))).status).toBe(
			409,
		);
		expect((await client.request(`${path}/unassign`, { method: "POST" })).status).toBe(204);
		expect(await photoPeople()).toEqual([null, null]);
	});

	it("takes back a confirmation, suggests only remaining matches and allows explicit reassignment", async () => {
		const { ctx } = runtime;
		const other = async (local: string) =>
			(await savePerson(ctx, null, { edit: person({ local }), baseUpdatedAt: null }, "owner")).id;
		const ruledOut = await other("林小美");
		const alternative = await other("陳明");
		const match = await insertFace(ctx, vector, { personId: alternative });
		await insertFace(ctx, vector, { personId: ruledOut });
		// A second matching face would suggest the original person again after a plain unassign.
		await insertFace(ctx, vector, { personId });
		const faceId = await insertFace(ctx, vector, { personId });
		const path = `/api/faces/${faceId}`;
		expect((await client.request(`${path}/reject`, json({ personIds: [ruledOut] }))).status).toBe(
			204,
		);
		expect(
			(await client.request(`/api/people/${personId}/avatar`, json({ faceId }, "PUT"))).status,
		).toBe(204);
		const before = await getPerson(ctx.db, personId);
		const photo = before.photos.find((entry) => entry.faces[0]?.id === faceId);
		if (!photo) throw new Error("Missing portrait");
		const rejected = async () =>
			(
				await ctx.db
					.selectFrom("face_rejection")
					.select("person_id")
					.where("face_id", "=", faceId)
					.execute()
			)
				.map((row) => row.person_id)
				.sort();
		const response = await client.request(`${path}/unassign`, json({ rejectPersonId: personId }));
		expect(response.status).toBe(200);
		const candidates = [{ personId: alternative, similarity: 1, faceId: match }];
		expect(await response.json()).toEqual({ faceId, candidates });
		expect(await matchFace(ctx.db, faceId)).toEqual(candidates);
		expect(await rejected()).toEqual([personId, ruledOut].sort());
		const after = await getPerson(ctx.db, personId);
		expect(after.avatarFaceId).toBeNull();
		expect(after.faces).toEqual(before.faces.filter((face) => face.id !== faceId));
		expect(after.photos).toContainEqual({
			...photo,
			faces: [{ ...photo.faces[0], personId: null }],
		});
		const log = await ctx.db
			.selectFrom("change_log")
			.select(["group_id", "action", "actor", "before_json", "after_json"])
			.where("entity_id", "=", faceId)
			.orderBy("id")
			.execute();
		expect(log).toMatchObject([
			{ action: "reject", after_json: JSON.stringify({ personIds: [ruledOut] }) },
			{ action: "unassign", actor: "owner", before_json: JSON.stringify({ personId }) },
			{ action: "reject", actor: "owner", after_json: JSON.stringify({ personIds: [personId] }) },
		]);
		expect(log[1]?.group_id).toBe(log[2]?.group_id);
		expect(log[1]?.group_id).not.toBe(log[0]?.group_id);
		expect((await client.request(`${path}/assign`, json({ personId }))).status).toBe(204);
		expect(await rejected()).toEqual([ruledOut]);
		expect((await getPerson(ctx.db, personId)).photos).toContainEqual(photo);
	});

	it("keeps plain unassign for missing and empty bodies and refuses invalid or stale decisions", async () => {
		const { ctx } = runtime;
		const faceId = await insertFace(ctx, vector, { personId });
		const path = `/api/faces/${faceId}/unassign`;
		const read = await client.anonymous(path, {
			...json({ rejectPersonId: personId }),
			headers: { ...(await token("read")), "Content-Type": "application/json" },
		});
		expect(read.status).toBe(403);
		for (const input of [
			{ ...json({}), body: "{" },
			json(null),
			json({ rejectPersonId: true }),
			json({ rejectPersonId: " " }),
			json({ reject: true }),
		]) {
			expect((await client.request(path, input)).status).toBe(400);
		}
		expect((await client.request(path, json({ rejectPersonId: "stale" }))).status).toBe(409);
		expect((await getPerson(ctx.db, personId)).faces).toMatchObject([{ id: faceId }]);
		for (const input of [{ method: "POST" }, { ...json({}), body: "" }, json({})]) {
			const id = await insertFace(ctx, vector, { personId });
			expect((await client.request(`/api/faces/${id}/unassign`, input)).status).toBe(204);
			expect((await getPerson(ctx.db, personId)).faces).toMatchObject([{ id: faceId }]);
			expect(await matchFace(ctx.db, id)).toMatchObject([{ personId }]);
		}
		expect(await ctx.db.selectFrom("face_rejection").selectAll().execute()).toEqual([]);
	});

	it("releases a printed face without moving the confirmed card or losing the crop", async () => {
		const { ctx } = runtime;
		const card = await createCard(ctx, { front: await renderTestCard() });
		engine.next({ vector });
		const faceIds = await detectCardImageFaces(ctx, await frontCrop(ctx, card.id));
		await confirmCard(
			ctx,
			card.id,
			{
				draft: wangFirstCard(),
				personId,
				baseUpdatedAt: null,
				isSelf: false,
				relationship: relationship(),
				faceIds,
			},
			"owner",
		);
		const before = await getPerson(ctx.db, personId);
		expect(before.cards).toMatchObject([{ id: card.id }]);
		expect(before.faces).toMatchObject([{ id: faceIds[0], source: "card_image" }]);
		const result = await client.request(
			`/api/faces/${faceIds[0]}/unassign`,
			json({ rejectPersonId: personId }),
		);
		expect(result.status).toBe(200);
		const after = await getPerson(ctx.db, personId);
		expect(after.cards).toEqual(before.cards);
		expect(after.faces).toEqual([]);
		expect((await getCardFaces(ctx.db, card.id)).printed).toEqual([
			{ ...before.faces[0], personId: null },
		]);
	});

	it("answers repeated candidate GETs for a read token without reviews or events", async () => {
		const { ctx } = runtime;
		await insertFace(ctx, vector, { personId });
		const card = await createCard(ctx, { front: await renderTestCard() });
		await insertFace(ctx, vector, { photoId: await insertPhoto(ctx, { cardId: card.id }) });
		const headers = await token("read");
		const events: string[] = [];
		ctx.events.subscribe((event) => events.push(event.type));
		for (let i = 0; i < 3; i++) {
			const result = await client.anonymous(`/api/cards/${card.id}/candidates`, { headers });
			expect(result.status).toBe(200);
			expect(cardCandidateListSchema.parse(await result.json()).items).toMatchObject([
				{ personId, strength: "likely" },
			]);
		}
		expect(await ctx.db.selectFrom("review_item").selectAll().execute()).toEqual([]);
		expect(events).toEqual([]);
	});

	it("refreshes the card question on assignment and removes it on release", async () => {
		const { ctx } = runtime;
		const card = await createCard(ctx, { front: await renderTestCard() });
		const faceId = await insertFace(ctx, vector, {
			photoId: await insertPhoto(ctx, { cardId: card.id }),
		});
		const questions = () =>
			ctx.db
				.selectFrom("review_item")
				.select(["status", "payload_json"])
				.where("card_id", "=", card.id)
				.where("kind", "=", "duplicate_person")
				.execute();
		const path = `/api/faces/${faceId}`;
		expect((await client.request(`${path}/assign`, json({ personId }))).status).toBe(204);
		expect(await questions()).toEqual([
			{ status: "open", payload_json: expect.stringContaining(personId) },
		]);
		expect((await client.request(`${path}/unassign`, { method: "POST" })).status).toBe(204);
		expect(await questions()).toMatchObject([{ status: "dismissed" }]);
	});

	it("shows portraits and printed faces and withdraws rejected matches from the card", async () => {
		const { ctx } = runtime;
		await insertFace(ctx, vector, { personId });
		const front = await renderTestCard();
		const card = await createCard(ctx, { front, portrait: await photoBytes() });
		const image = await frontCrop(ctx, card.id);
		const [photo] = (await getCardFaces(ctx.db, card.id)).photos;
		if (photo === undefined) throw new Error("Missing card pictures");
		engine.next({ vector: embedding({ 2: 1 }) });
		engine.next({ vector });
		const [printedId] = await detectCardImageFaces(ctx, image);
		const [faceId] = (await scanPersonPhoto(ctx, photo.id, "job")).faceIds;
		const path = `/api/cards/${card.id}`;
		const result = cardFacesSchema.parse(await (await client.request(`${path}/faces`)).json());
		expect(result).toMatchObject({
			photos: [{ id: photo.id, faces: [{ id: faceId, source: "person_photo" }] }],
			printed: [{ id: printedId, source: "card_image" }],
		});
		const candidates = async () =>
			cardCandidateListSchema.parse(await (await client.request(`${path}/candidates`)).json())
				.items;
		expect(await candidates()).toMatchObject([{ personId, reasons: ["face"] }]);
		const reject = await client.request(
			`/api/faces/${faceId}/reject`,
			json({ personIds: [personId] }),
		);
		expect(reject.status).toBe(204);
		expect(await candidates()).toEqual([]);
	});

	it("allows a read token to match a transient photo but refuses face edits", async () => {
		const headers = await token("read");
		const faceId = await insertFace(runtime.ctx, vector, { personId });
		engine.next({ vector });
		const { db } = runtime.ctx;
		const ids = () =>
			Promise.all([
				db.selectFrom("person").select("id").orderBy("id").execute(),
				db.selectFrom("face").select("id").orderBy("id").execute(),
				db.selectFrom("person_photo").select("id").orderBy("id").execute(),
			]);
		const before = await ids();
		const result = await client.anonymous(findPath, {
			method: "POST",
			headers,
			body: await photoForm(),
		});
		expect(result.status).toBe(200);
		expect(faceSearchResultSchema.parse(await result.json()).faces).toMatchObject([
			{ candidates: [{ personId, faceId, similarity: 1 }], score: 0.99 },
		]);
		expect(await ids()).toEqual(before);
		const refused = await client.anonymous(`/api/faces/${faceId}/unassign`, {
			method: "POST",
			headers,
		});
		expect(refused.status).toBe(403);
	});

	it("reports bad uploads, malformed decisions and missing records", async () => {
		const path = `/api/people/${personId}`;
		for (const [value, status] of [
			["text", 400],
			[new Blob([]), 400],
			[new Blob(["fake"]), 415],
		] as const) {
			const form = new FormData();
			form.set("photo", value);
			for (const url of [findPath, `${path}/photos`]) {
				expect((await client.request(url, { method: "POST", body: form })).status).toBe(status);
			}
		}
		expect((await client.request(`${path}/avatar`, json({}, "PUT"))).status).toBe(400);
		expect((await client.request("/api/faces/x/assign", json({ personId: "" }))).status).toBe(400);
		expect((await client.request("/api/faces/x/reject", json({ personIds: [] }))).status).toBe(400);
		for (const [url, init] of [
			["/api/photos/missing", {}],
			["/api/photos/missing", { method: "DELETE" }],
			["/api/cards/missing/faces", {}],
			["/api/people/missing/photos", { method: "POST", body: await photoForm() }],
			[`${path}/avatar`, json({ faceId: "missing" }, "PUT")],
			["/api/faces/missing/assign", json({ personId })],
			["/api/faces/missing/unassign", { method: "POST" }],
			["/api/faces/missing/reject", json({ personIds: [personId] })],
		] as const) {
			expect((await client.request(url, init)).status, url).toBe(404);
		}
	});
});

it("reports not_configured when face models are unavailable", async () => {
	const runtime = await createTestRuntime({}, { faces: null });
	try {
		const client = await signedInApp(runtime);
		const response = await client.request(findPath, { method: "POST", body: await photoForm() });
		expect(response.status).toBe(409);
		expect(await response.json()).toMatchObject({ error: { code: "not_configured" } });
	} finally {
		await runtime.dispose();
	}
});

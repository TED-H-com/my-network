import { createReadStream, existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCard, getCardDetail } from "../../src/server/domain/cards.ts";
import { confirmCard } from "../../src/server/domain/confirm.ts";
import { bytesToEmbedding, findByFace } from "../../src/server/domain/faces.ts";
import { getPerson } from "../../src/server/domain/people.ts";
import { listReviewItems, reviewQuerySchema } from "../../src/server/domain/review.ts";
import { checkModels, FACE_MODEL_FILES, FACE_MODEL_ID } from "../../src/server/face/models.ts";
import { createFaceProvision } from "../../src/server/face/provision.ts";
import { EMBEDDING_SIZE } from "../../src/server/face/types.ts";
import { type RunningServer, startServer } from "../../src/server/main.ts";
import { draft, draftIdentity } from "../helpers/drafts.ts";
import { renderTestCard } from "../helpers/images.ts";
import { createTestRuntime, type TestRuntime } from "../helpers/runtime.ts";

const realModels = resolve(
	import.meta.dirname,
	"../..",
	process.env.MYNETWORK_MODEL_DIR ?? "./models",
);
const haveModels = existsSync(realModels) || process.env.MYNETWORK_REQUIRE_MODELS === "1";

/** A portrait from the public-domain fixtures. The names on the cards below are made up. */
const portrait = (name: string) =>
	readFile(resolve(import.meta.dirname, "../fixtures/faces", `${name}.jpg`));

/**
 * The whole way with nothing standing in for anything: the server as it starts, the real
 * detector and recogniser, real pictures, the real database. Only the reading of the card's text
 * is left out; no provider is configured, as on a fresh installation.
 */
describe.skipIf(!haveModels)("a card and the face that came with it, on the real models", () => {
	let server: RunningServer;
	let prepared: TestRuntime;
	let dataDir: string;

	beforeEach(async () => {
		// The test runtime only prepares a data directory and a configuration; the server opens it.
		prepared = await createTestRuntime({ MYNETWORK_MODEL_DIR: realModels });
		dataDir = prepared.dataDir;
		await prepared.close();
		server = await startServer(prepared.config, prepared.storage);
	});
	afterEach(async () => {
		await server.close();
		await prepared.dispose();
	});

	it("starts with the installed models and recognises a person on their next card", async () => {
		const ctx = server.runtime.ctx;
		expect(ctx.faceModels.status()).toEqual({
			state: "ready",
			mode: "manual",
			model: FACE_MODEL_ID,
			modelDir: realModels,
			progress: null,
			error: null,
		});
		const open = async () =>
			(await listReviewItems(ctx.db, reviewQuerySchema.parse({ status: "open" }))).items;

		// A first card, and a photo of the person who handed it over.
		const first = await createCard(ctx, {
			front: await renderTestCard({ lines: ["王大明 David Wang", "範例科技股份有限公司"] }),
			portrait: await portrait("sun-yat-sen-1"),
		});
		await server.work.idle();
		const firstDetail = await getCardDetail(ctx.db, first.id);
		expect(firstDetail).toMatchObject({ processStatus: "ready", extractionStatus: "skipped" });
		expect(firstDetail.photos).toHaveLength(1);
		expect(firstDetail.photos[0]?.faces).toHaveLength(1);
		const face = firstDetail.photos[0]?.faces[0];
		if (face === undefined) throw new Error("the portrait shows no face");
		expect(face.personId).toBeNull();
		// Nobody is stored yet, so there is nobody to suggest and nothing to ask.
		expect(firstDetail.candidates).toEqual([]);
		expect(await open()).toEqual([]);

		const stored = await ctx.db
			.selectFrom("face")
			.select(["embedding", "model", "score"])
			.where("id", "=", face.id)
			.executeTakeFirstOrThrow();
		expect(stored.model).toBe(FACE_MODEL_ID);
		expect(stored.score).toBeGreaterThan(0.9);
		const vector = bytesToEmbedding(stored.embedding);
		expect(vector).toHaveLength(EMBEDDING_SIZE);
		expect(Math.hypot(...vector)).toBeCloseTo(1, 4);

		const confirmed = await confirmCard(
			ctx,
			first.id,
			{
				draft: draft({ local: "王大明", latin: "David Wang" }, [
					draftIdentity({ local: "範例科技股份有限公司" }, [{ local: "經理" }], {
						isPrimary: true,
					}),
				]),
				personId: null,
				baseUpdatedAt: null,
				isSelf: false,
				relationship: firstDetail.relationship,
				faceIds: [face.id],
			},
			"owner",
		);
		const wang = confirmed.personId;
		expect((await getPerson(ctx.db, wang)).faces.map((entry) => entry.id)).toEqual([face.id]);

		// Later: another card, from another organisation, and another photo of the same person.
		const second = await createCard(ctx, {
			front: await renderTestCard({ lines: ["台灣範例產業協會", "常務理事"] }),
			portrait: await portrait("sun-yat-sen-3"),
		});
		await server.work.idle();
		const secondDetail = await getCardDetail(ctx.db, second.id);
		expect(secondDetail.candidates).toHaveLength(1);
		expect(secondDetail.candidates[0]).toMatchObject({
			personId: wang,
			reasons: ["face"],
			strength: "likely",
		});
		// Measured 0.58 between these two portraits: above the line from which a face alone asks.
		expect(secondDetail.candidates[0]?.faceSimilarity).toBeGreaterThan(0.5);
		const asked = await open();
		expect(asked.map((item) => item.kind)).toEqual(["duplicate_person"]);
		// Asked, not decided: the new face is nobody's until the owner says so.
		const secondFace = secondDetail.photos[0]?.faces[0];
		if (secondFace === undefined) throw new Error("the second portrait shows no face");
		expect(secondFace.personId).toBeNull();
		expect((await getPerson(ctx.db, wang)).faces).toHaveLength(1);

		// The owner agrees: the second card becomes a second role of the same person.
		const before = await getPerson(ctx.db, wang);
		await confirmCard(
			ctx,
			second.id,
			{
				draft: draft({ local: "王大明" }, [
					draftIdentity({ local: "台灣範例產業協會" }, [{ local: "常務理事" }], {
						organizationKind: "association",
					}),
				]),
				personId: wang,
				baseUpdatedAt: before.updatedAt,
				isSelf: false,
				relationship: secondDetail.relationship,
				faceIds: [secondFace.id],
			},
			"owner",
		);
		const after = await getPerson(ctx.db, wang);
		expect(after.faces.map((entry) => entry.id).sort()).toEqual([face.id, secondFace.id].sort());
		expect(after.identities.map((identity) => identity.organization?.name.local).sort()).toEqual(
			["台灣範例產業協會", "範例科技股份有限公司"].sort(),
		);
		expect(after.cards.map((card) => card.id).sort()).toEqual([first.id, second.id].sort());
		expect(await open()).toEqual([]);

		// A stranger's card with a stranger's portrait: nobody is suggested.
		const third = await createCard(ctx, {
			front: await renderTestCard({ lines: ["林雅婷 Ya-Ting Lin"] }),
			portrait: await portrait("marie-curie-1"),
		});
		await server.work.idle();
		const thirdDetail = await getCardDetail(ctx.db, third.id);
		expect(thirdDetail.photos[0]?.faces).toHaveLength(1);
		expect(thirdDetail.candidates).toEqual([]);
		expect(await open()).toEqual([]);

		// "Who is this?" with a photo the installation has never seen.
		const found = await findByFace(ctx, await portrait("sun-yat-sen-2"));
		expect(found.faces).toHaveLength(1);
		expect(found.faces[0]?.candidates.map((candidate) => candidate.personId)).toEqual([wang]);
		expect(found.faces[0]?.candidates[0]?.similarity).toBeGreaterThan(0.5);
		const nobody = await findByFace(ctx, await portrait("soong-ching-ling-1"));
		expect(nobody.faces).toHaveLength(1);
		expect(nobody.faces[0]?.candidates).toEqual([]);

		// Stopping the server releases the models.
		await server.close();
		expect(ctx.faces).toBeNull();
	}, 60_000);

	it("does not wait for missing models: it fetches them, then looks at what was stored meanwhile", async () => {
		await server.close();
		// A download site on this machine that hands out the real files once the test lets it.
		let open: () => void = () => undefined;
		const gate = new Promise<void>((done) => {
			open = done;
		});
		const asked: string[] = [];
		const site = createServer((req, res) => {
			const file = FACE_MODEL_FILES.find((entry) => req.url === `/${entry.name}`);
			asked.push(req.url ?? "");
			if (file === undefined) {
				res.writeHead(404).end();
				return;
			}
			void gate.then(() => {
				res.writeHead(200, { "Content-Length": file.bytes });
				createReadStream(join(realModels, file.name)).pipe(res);
			});
		});
		await new Promise<void>((done, fail) => {
			site.once("error", fail);
			site.listen(0, "127.0.0.1", done);
		});
		try {
			const address = site.address();
			if (!address || typeof address === "string") throw new Error("No local test port");
			const modelDir = join(dataDir, "fetched-models");
			const silent = () => undefined;
			const faceModels = createFaceProvision({
				modelDir,
				mode: "auto",
				log: { debug: silent, info: silent, warn: silent, error: silent },
				files: FACE_MODEL_FILES.map((file) => ({
					...file,
					url: `http://127.0.0.1:${address.port}/${file.name}`,
				})),
			});
			const config = { ...server.runtime.ctx.config, modelDir, faceModels: "auto" as const };
			server = await startServer(config, { ...prepared.storage, faceModels });
			const ctx = server.runtime.ctx;

			// Up and taking cards while the models are on their way.
			expect(ctx.faces).toBeNull();
			await vi.waitFor(() => expect(ctx.faceModels.status().state).toBe("downloading"));
			const health = await fetch(`${server.localUrl}/api/health`);
			expect(health.status).toBe(200);
			const card = await createCard(ctx, {
				front: await renderTestCard(),
				portrait: await portrait("marie-curie-3"),
			});
			await server.work.idle();
			expect((await getCardDetail(ctx.db, card.id)).photos[0]?.faces).toEqual([]);

			open();
			// Joins the download that is already running.
			await ctx.faceModels.install();
			expect(ctx.faceModels.status()).toMatchObject({
				state: "ready",
				model: FACE_MODEL_ID,
				progress: null,
				error: null,
			});
			expect(asked).toEqual(FACE_MODEL_FILES.map((file) => `/${file.name}`));
			expect((await checkModels(modelDir)).present).toEqual(FACE_MODEL_FILES);

			await server.work.idle();
			const detail = await getCardDetail(ctx.db, card.id);
			expect(detail.photos[0]?.faces).toHaveLength(1);
			expect(detail.photos[0]?.faces[0]?.personId).toBeNull();
		} finally {
			await new Promise<void>((done) => {
				site.close(() => done());
				site.closeAllConnections();
			});
		}
	}, 60_000);

	it("finds the faces of photos stored while face features were switched off", async () => {
		// The same installation, first run without face features.
		await server.close();
		const config = server.runtime.ctx.config;
		server = await startServer({ ...config, faceModels: "off" }, prepared.storage);
		let ctx = server.runtime.ctx;
		expect(ctx.faces).toBeNull();
		const card = await createCard(ctx, {
			front: await renderTestCard(),
			portrait: await portrait("marie-curie-2"),
		});
		await server.work.idle();
		expect((await getCardDetail(ctx.db, card.id)).photos[0]?.faces).toEqual([]);
		await server.close();

		// Switched on again: the start finds the backlog by itself.
		server = await startServer(config, prepared.storage);
		ctx = server.runtime.ctx;
		await server.work.idle();
		const detail = await getCardDetail(ctx.db, card.id);
		expect(detail.photos[0]?.faces).toHaveLength(1);
		const job = await ctx.db
			.selectFrom("job")
			.select(["status", "result_json"])
			.where("kind", "=", "faces.backfill")
			.executeTakeFirstOrThrow();
		expect(job.status).toBe("done");
		expect(JSON.parse(job.result_json ?? "null")).toEqual({
			photos: 1,
			cardPictures: 1,
			failed: 0,
		});
	}, 60_000);
});

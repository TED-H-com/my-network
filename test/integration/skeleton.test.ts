import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { deleteTag, listTags } from "../../src/server/domain/tags.ts";
import { startServer } from "../../src/server/main.ts";
import { cardListSchema, cardSummarySchema } from "../../src/shared/api.ts";
import { DEFAULT_RELATIONSHIP_TAGS } from "../../src/shared/vocab.ts";
import { cookieFrom, signedInApp, TEST_PASSPHRASE } from "../helpers/http.ts";
import { renderTestCard } from "../helpers/images.ts";
import { createTestRuntime, type TestRuntime } from "../helpers/runtime.ts";

function cardForm(front: Buffer, back?: Buffer): FormData {
	const form = new FormData();
	form.append("front", new Blob([new Uint8Array(front)], { type: "image/jpeg" }), "front.jpg");
	if (back !== undefined) {
		form.append("back", new Blob([new Uint8Array(back)], { type: "image/jpeg" }), "back.jpg");
	}
	return form;
}

describe("walking skeleton: photo in, stored card out", () => {
	let runtime: TestRuntime;

	beforeEach(async () => {
		runtime = await createTestRuntime();
	});
	afterEach(async () => {
		await runtime.dispose();
	});

	it("stores an uploaded card, lists it and serves its images", async () => {
		const app = await signedInApp(runtime);
		const front = await renderTestCard();
		const back = await renderTestCard({ lines: ["David Wang", "Example Technology Co., Ltd."] });

		const created = await app.request("/api/cards", {
			method: "POST",
			body: cardForm(front, back),
		});
		expect(created.status).toBe(201);
		const card = cardSummarySchema.parse(await created.json());
		expect(card.status).toBe("draft");
		expect(card.images.map((image) => image.side)).toEqual(["front", "back"]);
		expect(card.images[0]).toMatchObject({ width: 900, height: 540 });

		const list = cardListSchema.parse(await (await app.request("/api/cards")).json());
		expect(list.items.map((item) => item.id)).toEqual([card.id]);
		expect(list.nextCursor).toBeNull();

		const frontImage = card.images[0];
		if (frontImage?.thumbSha == null) throw new Error("front image has no thumbnail");
		const original = await app.request(`/api/blobs/${frontImage.originalSha}`);
		expect(original.status).toBe(200);
		expect(original.headers.get("content-type")).toBe("image/jpeg");
		const originalMeta = await sharp(Buffer.from(await original.arrayBuffer())).metadata();
		expect([originalMeta.width, originalMeta.height]).toEqual([900, 540]);

		const thumb = await app.request(`/api/blobs/${frontImage.thumbSha}`);
		expect(thumb.headers.get("content-type")).toBe("image/webp");
		const thumbMeta = await sharp(Buffer.from(await thumb.arrayBuffer())).metadata();
		expect(thumbMeta.width).toBe(480);

		const cached = await app.request(`/api/blobs/${frontImage.originalSha}`, {
			headers: { "If-None-Match": original.headers.get("etag") ?? "" },
		});
		expect(cached.status).toBe(304);
	});

	it("keeps cards across a restart", async () => {
		const first = await (await signedInApp(runtime)).request("/api/cards", {
			method: "POST",
			body: cardForm(await renderTestCard()),
		});
		const card = cardSummarySchema.parse(await first.json());

		runtime = await runtime.reopen();
		const app = await signedInApp(runtime);
		const list = cardListSchema.parse(await (await app.request("/api/cards")).json());
		expect(list.items.map((item) => item.id)).toEqual([card.id]);
		const image = await app.request(`/api/blobs/${card.images[0]?.originalSha}`);
		expect(image.status).toBe(200);
	});

	it("pages newest first with a cursor", async () => {
		const app = await signedInApp(runtime);
		const ids: string[] = [];
		for (let i = 0; i < 3; i++) {
			const response = await app.request("/api/cards", {
				method: "POST",
				body: cardForm(await renderTestCard({ lines: [`Card ${i}`] })),
			});
			ids.push(cardSummarySchema.parse(await response.json()).id);
		}
		const firstPage = cardListSchema.parse(await (await app.request("/api/cards?limit=2")).json());
		expect(firstPage.items.map((item) => item.id)).toEqual([ids[2], ids[1]]);
		expect(firstPage.nextCursor).toBe(ids[1]);
		const secondPage = cardListSchema.parse(
			await (await app.request(`/api/cards?limit=2&cursor=${firstPage.nextCursor}`)).json(),
		);
		expect(secondPage.items.map((item) => item.id)).toEqual([ids[0]]);
		expect(secondPage.nextCursor).toBeNull();
	});

	it("rejects what is not an image and stores nothing", async () => {
		const app = await signedInApp(runtime);
		const notImage = await app.request("/api/cards", {
			method: "POST",
			body: cardForm(Buffer.from("this is not an image")),
		});
		expect(notImage.status).toBe(415);
		expect(await notImage.json()).toMatchObject({ error: { code: "unsupported_media" } });

		const missing = await app.request("/api/cards", { method: "POST", body: new FormData() });
		expect(missing.status).toBe(400);

		const json = await app.request("/api/cards", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: "{}",
		});
		expect(json.status).toBe(415);

		const list = cardListSchema.parse(await (await app.request("/api/cards")).json());
		expect(list.items).toEqual([]);
		const blobs = await runtime.ctx.db.selectFrom("blob").select("sha256").execute();
		expect(blobs).toEqual([]);
	});

	it("answers unknown API routes and malformed keys with JSON errors", async () => {
		const app = await signedInApp(runtime);
		const unknown = await app.request("/api/nope");
		expect(unknown.status).toBe(404);
		expect(await unknown.json()).toMatchObject({ error: { code: "not_found" } });
		const badKey = await app.request("/api/blobs/not-a-hash");
		expect(badKey.status).toBe(400);
		const absent = await app.request(`/api/blobs/${"0".repeat(64)}`);
		expect(absent.status).toBe(404);
	});

	it("serves the same API over a real socket", async () => {
		await runtime.close();
		const server = await startServer(runtime.config, runtime.storage);
		try {
			const health = await fetch(`${server.localUrl}/api/health`);
			expect(await health.json()).toMatchObject({ status: "ok", backend: "local" });
			// Nothing but health answers before the owner has signed in.
			const refused = await fetch(`${server.localUrl}/api/cards`);
			expect(refused.status).toBe(401);

			// First run, the real way: the code the server printed, then a passphrase.
			expect(server.setupCode).toMatch(/^[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}$/);
			const setup = await fetch(`${server.localUrl}/api/setup`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ code: server.setupCode, passphrase: TEST_PASSPHRASE }),
			});
			expect(setup.status).toBe(200);
			const cookie = cookieFrom(setup);
			if (cookie === null) throw new Error("setup did not set a session cookie");

			const created = await fetch(`${server.localUrl}/api/cards`, {
				method: "POST",
				headers: { Cookie: cookie, Origin: server.localUrl },
				body: cardForm(await renderTestCard()),
			});
			expect(created.status).toBe(201);
			const card = cardSummarySchema.parse(await created.json());
			expect(card.processStatus).toBe("queued");

			// The server works on the card by itself; no provider is configured, so nothing is read.
			await server.work.idle();
			const prepared = await fetch(`${server.localUrl}/api/cards/${card.id}`, {
				headers: { Cookie: cookie },
			});
			const after = cardSummarySchema.parse(await prepared.json());
			expect(after).toMatchObject({ processStatus: "ready", extractionStatus: "skipped" });
			expect(after.images[0]?.croppedSha).toMatch(/^[0-9a-f]{64}$/);
			const flattened = await fetch(`${server.localUrl}/api/blobs/${after.images[0]?.croppedSha}`, {
				headers: { Cookie: cookie },
			});
			expect(flattened.status).toBe(200);
			expect(flattened.headers.get("content-type")).toBe("image/jpeg");
		} finally {
			await server.close();
		}
	});

	it("gives a new installation the usual relationship tags, once", async () => {
		await runtime.close();
		const first = await startServer(runtime.config);
		try {
			const tags = await listTags(first.runtime.ctx.db);
			expect(tags.map((tag) => [tag.category, tag.name]).sort()).toEqual(
				DEFAULT_RELATIONSHIP_TAGS.map((name) => ["relationship", name]).sort(),
			);
			const friend = tags.find((tag) => tag.name === "朋友");
			if (friend === undefined) throw new Error("the tag 朋友 was not offered");
			await deleteTag(first.runtime.ctx, friend.id, "owner");
		} finally {
			await first.close();
		}

		// What the owner threw away does not come back with the next start.
		const second = await startServer(runtime.config);
		try {
			const names = (await listTags(second.runtime.ctx.db)).map((tag) => tag.name);
			expect(names.sort()).toEqual(
				DEFAULT_RELATIONSHIP_TAGS.filter((name) => name !== "朋友").sort(),
			);
		} finally {
			await second.close();
		}
	});

	it("finishes a card that was captured just before the server stopped", async () => {
		await runtime.close();
		const first = await startServer(runtime.config, runtime.storage);
		let cardId: string;
		let cookie: string;
		try {
			const setup = await fetch(`${first.localUrl}/api/setup`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ code: first.setupCode, passphrase: TEST_PASSPHRASE }),
			});
			cookie = cookieFrom(setup) ?? "";
			const created = await fetch(`${first.localUrl}/api/cards`, {
				method: "POST",
				headers: { Cookie: cookie, Origin: first.localUrl },
				body: cardForm(await renderTestCard()),
			});
			cardId = cardSummarySchema.parse(await created.json()).id;
		} finally {
			// Stopped at once: the card may or may not have been worked on yet.
			await first.close();
		}

		const second = await startServer(runtime.config, runtime.storage);
		try {
			expect(second.setupCode).toBeNull();
			await second.work.idle();
			const response = await fetch(`${second.localUrl}/api/cards/${cardId}`, {
				headers: { Cookie: cookie },
			});
			expect(cardSummarySchema.parse(await response.json())).toMatchObject({
				processStatus: "ready",
				extractionStatus: "skipped",
			});
			const unfinished = await second.runtime.ctx.db
				.selectFrom("job")
				.select("id")
				.where("status", "in", ["queued", "running"])
				.execute();
			expect(unfinished).toEqual([]);
		} finally {
			await second.close();
		}
	});
});

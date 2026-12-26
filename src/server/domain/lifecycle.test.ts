import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { draft, draftIdentity, relationship, wangFirstCard } from "../../../test/helpers/drafts.ts";
import { renderTestCard } from "../../../test/helpers/images.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { saveBlob } from "../blobs/blobs.ts";
import type { AppContext } from "../context.ts";
import { createCard } from "./cards.ts";
import { confirmCard } from "./confirm.ts";
import {
	archiveCard,
	archivePerson,
	deleteCard,
	deletePerson,
	restoreCard,
	restorePerson,
	sweepUnreferencedBlobs,
} from "./lifecycle.ts";
import { loadPersonSummaries } from "./people-read.ts";
import { openReviewItem } from "./review.ts";

describe("archiving and erasing", () => {
	let runtime: TestRuntime;
	let ctx: AppContext;
	let clock: number;

	beforeEach(async () => {
		clock = Date.parse("2026-12-26T09:00:00.000Z");
		runtime = await createTestRuntime({}, { now: () => new Date(clock) });
		ctx = runtime.ctx;
	});
	afterEach(async () => {
		await runtime.dispose();
	});

	async function confirmed(cardDraft = wangFirstCard(), background = "#fdfcf7") {
		const card = await createCard(ctx, { front: await renderTestCard({ background }) });
		const result = await confirmCard(
			ctx,
			card.id,
			{
				draft: cardDraft,
				personId: null,
				baseUpdatedAt: null,
				isSelf: false,
				relationship: relationship(),
				faceIds: [],
			},
			"owner",
		);
		clock += 60_000;
		return result;
	}
	const count = async (
		table: "person" | "card" | "identity" | "contact_point" | "blob" | "change_log",
	) =>
		Number(
			(
				await ctx.db
					.selectFrom(table)
					.select((eb) => eb.fn.countAll<number>().as("n"))
					.executeTakeFirstOrThrow()
			).n,
		);

	it("archives and restores a person and a card", async () => {
		const { personId, cardId } = await confirmed();
		await archivePerson(ctx, personId, "owner");
		expect((await loadPersonSummaries(ctx.db, [personId]))[0]?.status).toBe("archived");
		await archivePerson(ctx, personId, "owner");
		await restorePerson(ctx, personId, "owner");
		expect((await loadPersonSummaries(ctx.db, [personId]))[0]?.status).toBe("active");

		await archiveCard(ctx, cardId, "owner");
		expect((await loadPersonSummaries(ctx.db, [personId]))[0]?.cardCount).toBe(0);
		await restoreCard(ctx, cardId, "owner");
		const card = await ctx.db
			.selectFrom("card")
			.select("status")
			.where("id", "=", cardId)
			.executeTakeFirstOrThrow();
		expect(card.status).toBe("confirmed");
		await expect(archivePerson(ctx, "missing", "owner")).rejects.toMatchObject({
			code: "not_found",
		});
	});

	it("erases a person with their cards, history and image bytes", async () => {
		const wang = await confirmed();
		const lin = await confirmed(
			draft({ local: "林美華" }, [draftIdentity({ local: "另一家公司" }, [{ local: "經理" }])]),
			"#eef2ff",
		);
		await openReviewItem(ctx.db, ctx.now().toISOString(), {
			kind: "tag_suggestion",
			subjectKey: `tag_suggestion:${wang.personId}`,
			personId: wang.personId,
			payload: { tags: [{ name: "半導體", category: "industry" }] },
		});
		const blobsBefore = await count("blob");

		await deletePerson(ctx, wang.personId, { deleteCards: true }, "owner");
		expect(await count("person")).toBe(1);
		expect(await count("card")).toBe(1);
		expect((await loadPersonSummaries(ctx.db, [lin.personId]))[0]?.name.local).toBe("林美華");
		// History of the erased person is gone; only the fact of the deletion remains.
		const log = await ctx.db
			.selectFrom("change_log")
			.selectAll()
			.where("entity_id", "=", wang.personId)
			.execute();
		expect(log.map((row) => [row.action, row.before_json])).toEqual([["delete", null]]);
		expect(JSON.stringify(log)).not.toContain("王大明");

		// Bytes are swept once the grace period has passed, and only the unreferenced ones.
		expect(await sweepUnreferencedBlobs(ctx)).toEqual({ blobs: 0, bytes: 0 });
		clock += 2 * 60 * 60 * 1000;
		const swept = await sweepUnreferencedBlobs(ctx);
		expect(swept.blobs).toBe(2);
		expect(swept.bytes).toBeGreaterThan(1000);
		expect(await count("blob")).toBe(blobsBefore - 2);
		let stored = 0;
		for await (const _ of ctx.blobs.list()) stored += 1;
		expect(stored).toBe(blobsBefore - 2);
	});

	it("serializes the scheduled and pre-backup sweeps on the same installation", async () => {
		const bytes = await renderTestCard();
		await saveBlob(ctx, ctx.db, { bytes, mime: "image/jpeg" });
		clock += 2 * 60 * 60 * 1000;
		const remove = vi.spyOn(ctx.blobs, "delete");
		const [scheduled, backup] = await Promise.all([
			sweepUnreferencedBlobs(ctx),
			sweepUnreferencedBlobs(ctx),
		]);
		expect(remove).toHaveBeenCalledTimes(1);
		expect(scheduled).toEqual({ blobs: 1, bytes: bytes.length });
		expect(backup).toEqual({ blobs: 0, bytes: 0 });
	});

	it("can erase a person and leave their cards as unassigned drafts", async () => {
		const { personId, cardId } = await confirmed();
		await deletePerson(ctx, personId, { deleteCards: false }, "owner");
		expect(await count("person")).toBe(0);
		expect(await count("identity")).toBe(0);
		expect(await count("contact_point")).toBe(0);
		const card = await ctx.db
			.selectFrom("card")
			.selectAll()
			.where("id", "=", cardId)
			.executeTakeFirstOrThrow();
		expect(card).toMatchObject({ status: "draft", person_id: null });
	});

	it("erases a card and keeps what it taught about the person", async () => {
		const { personId, cardId } = await confirmed();
		await deleteCard(ctx, cardId, "owner");
		expect(await count("card")).toBe(0);
		const [wang] = await loadPersonSummaries(ctx.db, [personId]);
		expect(wang).toMatchObject({ identityCount: 2, cardCount: 0 });
		await expect(deleteCard(ctx, cardId, "owner")).rejects.toMatchObject({ code: "not_found" });
	});
});

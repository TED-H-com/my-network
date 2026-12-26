import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { draft, relationship } from "../../../test/helpers/drafts.ts";
import { renderTestCard } from "../../../test/helpers/images.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { Hold, readsTable } from "../../../test/helpers/staging.ts";
import { MOCK_API_KEY } from "../../../tools/mock-upstream/server.ts";
import { useMockUpstream } from "../../../tools/mock-upstream/testkit.ts";
import { emptyDraft, emptyExtraction } from "../../shared/extraction.ts";
import type { AppContext } from "../context.ts";
import {
	createCard,
	getCardDetail,
	loadCardRow,
	resetCardDraft,
	saveCardDraft,
	saveCardRelationship,
} from "./cards.ts";
import { createCardWork } from "./pipeline.ts";

const first = draft({ local: "測試甲" }, []);
const second = draft({ local: "測試乙" }, []);
const meeting = relationship({ receivedDate: "2026-01-01", occasion: "Workshop" });
const later = relationship({ note: "Second meeting" });
const conflict = { code: "conflict", status: 409 };

describe("saving an open card", () => {
	const mock = useMockUpstream();
	let runtime: TestRuntime;
	let ctx: AppContext;
	let id: string;
	beforeEach(async () => {
		runtime = await createTestRuntime(
			{
				MYNETWORK_AI_PROVIDER: "openai-compatible",
				MYNETWORK_AI_MODEL: "mock-gpt-small",
				MYNETWORK_AI_API_KEY: MOCK_API_KEY,
				MYNETWORK_AI_BASE_URL: mock().url,
			},
			{ faces: null },
		);
		ctx = runtime.ctx;
		id = (await createCard(ctx, { front: await renderTestCard() })).id;
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		await runtime.dispose();
	});

	const changes = () =>
		ctx.db.selectFrom("change_log").selectAll().where("entity_id", "=", id).orderBy("id").execute();

	it("compares just the edited content and leaves stale saves and identical retries untouched", async () => {
		const opened = await getCardDetail(ctx.db, id);
		await ctx.db
			.updateTable("card")
			.set({ process_status: "running", image_rev: 1 })
			.where("id", "=", id)
			.execute();
		await saveCardDraft(ctx, id, first, opened.draft);
		await saveCardRelationship(ctx, id, meeting, "token:sender", opened.relationship);
		expect(await getCardDetail(ctx.db, id)).toMatchObject({ draft: first, relationship: meeting });
		const row = await loadCardRow(ctx.db, id);
		const log = await changes();
		expect(log).toHaveLength(2);
		expect(log[1]).toMatchObject({ action: "relationship", actor: "token:sender" });
		const publish = vi.spyOn(ctx.events, "publish");
		const laterCtx = { ...ctx, now: () => new Date("2030-01-01") };
		await expect(saveCardDraft(laterCtx, id, second, opened.draft)).rejects.toMatchObject(conflict);
		await expect(
			saveCardRelationship(laterCtx, id, later, "owner", opened.relationship),
		).rejects.toMatchObject(conflict);
		const { otherText, ...rest } = first;
		await saveCardDraft(laterCtx, id, { otherText, ...rest }, opened.draft);
		await saveCardRelationship(
			laterCtx,
			id,
			{ ...meeting, occasion: " Workshop " },
			"owner",
			opened.relationship,
		);
		await saveCardDraft(laterCtx, id, first);
		await saveCardRelationship(laterCtx, id, meeting, "owner");
		expect(await loadCardRow(ctx.db, id)).toEqual(row);
		expect(await changes()).toEqual(log);
		expect(publish).not.toHaveBeenCalled();
	});

	it("accepts reordered JSON, rejects a reset and keeps last-write-wins without a base", async () => {
		const { otherText, ...fields } = first;
		await ctx.db
			.updateTable("card")
			.set({ draft_json: JSON.stringify({ otherText, ...fields }, null, 2) })
			.where("id", "=", id)
			.execute();
		await saveCardDraft(ctx, id, second, first);
		expect((await getCardDetail(ctx.db, id)).draft).toEqual(second);
		await resetCardDraft(ctx, id);
		await expect(saveCardDraft(ctx, id, first, second)).rejects.toMatchObject(conflict);
		await saveCardDraft(ctx, id, first);
		await saveCardDraft(ctx, id, second);
		await saveCardRelationship(ctx, id, meeting, "owner");
		await saveCardRelationship(ctx, id, later, "owner");
		expect(await getCardDetail(ctx.db, id)).toMatchObject({ draft: second, relationship: later });
	});

	it("keeps an AI reading that arrived after opening the editor", async () => {
		const opened = await getCardDetail(ctx.db, id);
		mock().control.enqueue({
			value: { ...emptyExtraction(), person: { name: second.person.name, reading: "" } },
		});
		const work = createCardWork(ctx, { retryDelayMs: () => 0 });
		try {
			await work.idle();
		} finally {
			await work.stop();
		}
		await expect(saveCardDraft(ctx, id, first, opened.draft)).rejects.toMatchObject(conflict);
		expect(await getCardDetail(ctx.db, id)).toMatchObject({ draftSource: "ai", draft: second });
	});

	it.each([false, true])(
		"rejects a write between reading and updating the draft (stored text: %s)",
		async (hasDraft) => {
			const base = hasDraft ? first : emptyDraft();
			if (hasDraft) await saveCardDraft(ctx, id, base);
			const hold = new Hold(readsTable("card"));
			const saving = saveCardDraft({ ...ctx, db: ctx.db.withPlugin(hold) }, id, second, base);
			await hold.reached;
			const winner = draft({ local: "測試丙" }, []);
			try {
				await ctx.db
					.updateTable("card")
					.set({ draft_json: JSON.stringify(winner) })
					.where("id", "=", id)
					.execute();
			} finally {
				hold.release();
			}
			await expect(saving).rejects.toMatchObject(conflict);
			expect((await getCardDetail(ctx.db, id)).draft).toEqual(winner);
		},
	);

	it("checks the relationship again in the update before logging it", async () => {
		const hold = new Hold(readsTable("card"));
		const db = ctx.db.withPlugin(hold);
		// Stage the competing change on the same connection so SQLite can run it mid-transaction.
		const transaction = db.transaction();
		const execute = transaction.execute.bind(transaction);
		transaction.execute = (run) =>
			execute(async (tx) => {
				const saving = run(tx);
				await hold.reached;
				try {
					await tx
						.updateTable("card")
						.set({ note: "Concurrent edit" })
						.where("id", "=", id)
						.execute();
				} finally {
					hold.release();
				}
				return saving;
			});
		vi.spyOn(db, "transaction").mockReturnValueOnce(transaction);
		await expect(
			saveCardRelationship({ ...ctx, db }, id, meeting, "owner", relationship()),
		).rejects.toMatchObject(conflict);
		expect(await changes()).toHaveLength(1);
	});
});

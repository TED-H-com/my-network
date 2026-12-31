import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { draft, relationship } from "../../../test/helpers/drafts.ts";
import { renderTestCard } from "../../../test/helpers/images.ts";
import { person } from "../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { Hold, readsTable } from "../../../test/helpers/staging.ts";
import { MOCK_API_KEY } from "../../../tools/mock-upstream/server.ts";
import { useMockUpstream } from "../../../tools/mock-upstream/testkit.ts";
import { emptyDraft, emptyExtraction } from "../../shared/extraction.ts";
import type { AppContext } from "../context.ts";
import * as transactions from "../db/util.ts";
import {
	createCard,
	getCardDetail,
	listCards,
	loadCardRow,
	readWaitingCards,
	refreshCardCandidates,
	resetCardDraft,
	saveCardDraft,
	saveCardRelationship,
	setCardSide,
} from "./cards.ts";
import { confirmCard, previewConfirm } from "./confirm.ts";
import { archiveCard, deleteCard, deletePerson } from "./lifecycle.ts";
import { emptyFilter, findPeopleIds, savePerson } from "./people.ts";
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
		const execute = transactions.writeTransaction;
		vi.spyOn(transactions, "writeTransaction").mockImplementationOnce((db, run) =>
			execute(db, async (tx) => {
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
			}),
		);
		await expect(
			saveCardRelationship({ ...ctx, db }, id, meeting, "owner", relationship()),
		).rejects.toMatchObject(conflict);
		expect(await changes()).toHaveLength(1);
	});
});

describe("cards across edits and deletions", () => {
	let runtime: TestRuntime;
	let ctx: AppContext;
	let front: Buffer;
	beforeEach(async () => {
		runtime = await createTestRuntime({}, { now: () => new Date("2026-12-26T09:00:00Z") });
		ctx = runtime.ctx;
		front = await renderTestCard();
	});
	afterEach(async () => runtime.dispose());

	const add = async () =>
		(await savePerson(ctx, null, { edit: person(first.person.name), baseUpdatedAt: null }, "owner"))
			.id;

	it("filters by holder and refreshes search after changing a dated introduction", async () => {
		const introducerPersonId = await add();
		const base = { ...meeting, introducerPersonId };
		const { id } = await createCard(ctx, { front, relationship: base });
		await createCard(ctx, { front });
		const { personId } = await confirmCard(
			ctx,
			id,
			{
				personId: null,
				baseUpdatedAt: null,
				isSelf: false,
				relationship: base,
				faceIds: [],
				draft: second,
			},
			"owner",
		);
		expect(
			(await listCards(ctx.db, { status: "active", limit: 10, personId })).items.map((c) => c.id),
		).toEqual([id]);
		expect(await refreshCardCandidates(ctx, id)).toEqual([]);
		await expect(
			saveCardRelationship(ctx, id, { ...base, introducerPersonId: personId }, "owner", base),
		).rejects.toMatchObject({ code: "bad_request" });
		await saveCardRelationship(ctx, id, { ...base, note: "Meadowbrook" }, "owner", base);
		expect((await getCardDetail(ctx.db, id)).introducer?.id).toBe(introducerPersonId);
		expect(await findPeopleIds(ctx, { ...emptyFilter(), terms: ["meadowbrook"] })).toEqual([
			personId,
		]);
		await setCardSide(ctx, id, "back", front, "owner");
		expect(await getCardDetail(ctx.db, id)).toMatchObject({
			status: "confirmed",
			personId,
			images: [{ side: "front" }, { side: "back" }],
		});
		await archiveCard(ctx, id, "owner");
		await expect(setCardSide(ctx, id, "front", front, "owner")).rejects.toMatchObject(conflict);
	});

	it("keeps the capture when the chosen introducer disappears before storage", async () => {
		const introducerPersonId = await add();
		const hold = new Hold(readsTable("capture_key"));
		const introducerText = "Test guide";
		const creating = createCard(
			{ ...ctx, db: ctx.db.withPlugin(hold) },
			{
				front,
				clientKey: "offline-capture",
				relationship: relationship({ introducerPersonId, introducerText }),
			},
		);
		await hold.reached;
		try {
			await deletePerson(ctx, introducerPersonId, { deleteCards: false }, "owner");
		} finally {
			hold.release();
		}
		const card = await creating;
		expect(card.introducerCleared).toBe(true);
		expect(await getCardDetail(ctx.db, card.id)).toMatchObject({
			introducer: null,
			relationship: { introducerPersonId: null, introducerText },
		});
	});

	it("drops a deleted candidate and introducer while loading a draft", async () => {
		const introducerPersonId = await add();
		const { id } = await createCard(ctx, {
			front,
			relationship: relationship({ introducerPersonId }),
		});
		await saveCardDraft(ctx, id, first);
		expect((await getCardDetail(ctx.db, id)).candidates.map((c) => c.person.id)).toEqual([
			introducerPersonId,
		]);
		const hold = new Hold(readsTable("person"));
		const loading = getCardDetail(ctx.db.withPlugin(hold), id);
		await hold.reached;
		try {
			await deletePerson(ctx, introducerPersonId, { deleteCards: false }, "owner");
		} finally {
			hold.release();
		}
		expect(await loading).toMatchObject({ candidates: [], introducer: null });
	});

	it("finishes an in-flight detail or list read when the card and its holder are erased", async () => {
		const { id } = await createCard(ctx, { front });
		const { personId } = await confirmCard(
			ctx,
			id,
			{
				personId: null,
				baseUpdatedAt: null,
				isSelf: false,
				relationship: relationship(),
				faceIds: [],
				draft: second,
			},
			"owner",
		);
		const one = new Hold(readsTable("card"));
		const many = new Hold(readsTable("card"));
		const loading = getCardDetail(ctx.db.withPlugin(one), id);
		const listing = listCards(ctx.db.withPlugin(many), { status: "active", limit: 5 });
		await Promise.all([one.reached, many.reached]);
		try {
			await deletePerson(ctx, personId, { deleteCards: true }, "owner");
		} finally {
			one.release();
			many.release();
		}
		expect(await loading).toMatchObject({ person: null, images: [], codes: [] });
		expect((await listing).items).toMatchObject([{ id, images: [] }]);
		await expect(getCardDetail(ctx.db, id)).rejects.toMatchObject({ code: "not_found" });
	});

	it("does not queue a waiting draft deleted during the bulk read", async () => {
		const { id } = await createCard(ctx, { front });
		await ctx.db
			.updateTable("card")
			.set({ process_status: "ready", extraction_status: "skipped" })
			.where("id", "=", id)
			.execute();
		const hold = new Hold(readsTable("card"));
		const starting = readWaitingCards(
			{
				...ctx,
				withSnapshot: (work) => ctx.withSnapshot((snapshot) => work(snapshot.withPlugin(hold))),
			},
			{ includeFailed: true },
		);
		await hold.reached;
		try {
			await deleteCard(ctx, id, "owner");
		} finally {
			hold.release();
		}
		expect(await starting).toBe(0);
		expect(
			await ctx.db.selectFrom("job").select("id").where("kind", "=", "card.read").execute(),
		).toEqual([]);
	});

	it("leaves incompatible saved readings editable with no attributed AI tags", async () => {
		const { id } = await createCard(ctx, { front });
		await ctx.db
			.updateTable("card")
			.set({ draft_json: "{}", extraction_json: "{}" })
			.where("id", "=", id)
			.execute();
		await ctx.db
			.updateTable("card_image")
			.set({ crop_quad_json: "[]" })
			.where("card_id", "=", id)
			.execute();
		expect(await getCardDetail(ctx.db, id)).toMatchObject({
			draft: emptyDraft(),
			extraction: null,
			images: [{ quad: null }],
		});
		const next = draft({ latin: "Lin" }, [], { tags: [{ name: "Optics", category: "industry" }] });
		await saveCardDraft(ctx, id, next);
		const preview = await previewConfirm(ctx, id, {
			personId: null,
			draft: next,
			autoLink: false,
			isSelf: false,
		});
		expect(preview.edit.tags).toEqual([{ name: "Optics", category: "industry", source: "user" }]);
	});
});

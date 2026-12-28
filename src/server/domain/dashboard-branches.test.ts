import { decodePDFRawStream, PDFArray, PDFDocument, PDFRawStream } from "pdf-lib";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { renderTestCard } from "../../../test/helpers/images.ts";
import { person } from "../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { Hold, readsTable } from "../../../test/helpers/staging.ts";
import { scanSheetQuerySchema } from "../../shared/api.ts";
import type { AppContext } from "../context.ts";
import { createCard } from "./cards.ts";
import { getDashboard, getStorageInfo } from "./dashboard.ts";
import { deletePerson } from "./lifecycle.ts";
import { savePerson } from "./people.ts";
import { scanSheet } from "./print.ts";

let runtime: TestRuntime;
let ctx: AppContext;
beforeEach(async () => {
	runtime = await createTestRuntime(
		{ MYNETWORK_TIME_ZONE: "Asia/Taipei" },
		{ now: () => new Date("2026-12-26T02:00:00Z") },
	);
	ctx = runtime.ctx;
});
afterEach(async () => runtime.dispose());

it("leaves the upcoming note blank if the contact disappears between the summary and note reads", async () => {
	const edit = person(
		{ local: "王大明" },
		{ nextFollowupDate: "2026-12-27", nextFollowupNote: "回電" },
	);
	const { id } = await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
	// One contact, no due follow-ups. Recent reads roles first, then upcoming.
	let summaries = 0;
	const roles = readsTable("identity");
	const hold = new Hold((node) => roles(node) && ++summaries === 2);
	const reading = getDashboard({ ...ctx, db: ctx.db.withPlugin(hold) });
	try {
		await hold.reached;
		await deletePerson(ctx, id, { deleteCards: false }, "owner");
		hold.release();
		expect((await reading).followups.upcoming).toMatchObject([{ person: { id }, note: "" }]);
		expect((await getDashboard(ctx)).followups.upcoming).toEqual([]);
	} finally {
		hold.release();
	}
});

it("does not report free space on the local host for Supabase storage", async () => {
	expect((await getStorageInfo(ctx)).freeBytes).toEqual(expect.any(Number));
	expect(
		await getStorageInfo({ ...ctx, config: { ...ctx.config, backend: "supabase" } }),
	).toMatchObject({ backend: "supabase", freeBytes: null });
});

it("prints both cards while fetching their shared scan from storage only once", async () => {
	const front = await renderTestCard();
	const a = await createCard(ctx, { front });
	const b = await createCard(ctx, { front });
	expect(a.id).not.toBe(b.id);
	using reads = vi.spyOn(ctx.blobs, "get");
	const { pdf } = await scanSheet(
		ctx,
		scanSheetQuerySchema.parse({ cards: [a.id, b.id].join(","), backs: "none" }),
	);
	const doc = await PDFDocument.load(pdf);
	expect(doc.getPageCount()).toBe(1);
	const contents = doc.getPage(0).node.Contents();
	expect.assert(contents instanceof PDFArray);
	const commands = contents
		.asArray()
		.map((_, i) =>
			Buffer.from(decodePDFRawStream(contents.lookup(i, PDFRawStream)).decode()).toString("ascii"),
		)
		.join("\n");
	expect(commands.match(/^\/\S+ Do$/gm)).toHaveLength(2);
	expect(reads).toHaveBeenCalledTimes(1);
});

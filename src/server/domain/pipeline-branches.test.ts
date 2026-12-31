import { createWriteStream } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { embedding, ScriptedFaceEngine } from "../../../test/helpers/faces.ts";
import { renderTestCard } from "../../../test/helpers/images.ts";
import { createTestRuntime } from "../../../test/helpers/runtime.ts";
import { Hold, readsTable, writesColumn } from "../../../test/helpers/staging.ts";
import { MOCK_API_KEY } from "../../../tools/mock-upstream/server.ts";
import { useMockUpstream } from "../../../tools/mock-upstream/testkit.ts";
import { emptyExtraction } from "../../shared/extraction.ts";
import { restoreBackup } from "../backup/index.ts";
import { schemaVersion } from "../db/connect.ts";
import { restoreInstallationBackup, writeInstallationBackup } from "./backup.ts";
import { adjustCardImage, createCard, getCardDetail, setCardSide } from "./cards.ts";
import { deleteCard } from "./lifecycle.ts";
import { createCardWork } from "./pipeline.ts";

describe("Card rotation during restore", () => {
	const mock = useMockUpstream();

	it("preserves printed faces when a restored manual crop replaces the front at the same revision during automatic rotation", async ({
		onTestFinished,
	}) => {
		const engine = new ScriptedFaceEngine();
		const original = await createTestRuntime({}, { faces: engine });
		onTestFinished(() => original.dispose());
		const other = await createTestRuntime({
			MYNETWORK_AI_PROVIDER: "openai-compatible",
			MYNETWORK_AI_MODEL: "mock-gpt-small",
			MYNETWORK_AI_API_KEY: MOCK_API_KEY,
			MYNETWORK_AI_BASE_URL: mock().url,
		});
		onTestFinished(() => other.dispose());
		const { ctx } = other;
		const copy = async (name: string) => {
			const path = join(original.dataDir, name);
			await writeInstallationBackup(original.ctx, createWriteStream(path));
			await restoreInstallationBackup(ctx, path);
		};
		const { id } = await createCard(original.ctx, { front: await renderTestCard() });
		await copy("initial.zip");
		// Both installations reach revision one independently. One owner turns the front,
		// while the other adds a back and gets a provider reading of the untouched front.
		await adjustCardImage(original.ctx, id, "front", { quad: null, rotation: 180 }, "owner");
		engine.next({ vector: embedding({ 0: 1 }), x: 80, y: 60 });
		const work = createCardWork(original.ctx);
		try {
			await work.idle();
		} finally {
			await work.stop();
		}
		const manual = await getCardDetail(original.ctx.db, id);
		expect(manual.printedFaces).toHaveLength(1);
		expect(manual.images[0]).toMatchObject({ rotation: 180, cropMethod: "manual" });
		await setCardSide(ctx, id, "back", await renderTestCard({ lines: ["Back"] }), "owner");
		mock().control.enqueue({ value: { ...emptyExtraction(), uprightRotation: "90" } });
		const saveAnswer = writesColumn("card", "extraction_json");
		const front = readsTable("card_image");
		let answered = false;
		const hold = new Hold((node) => {
			if (saveAnswer(node)) answered = true;
			return answered && front(node);
		});
		const reader = createCardWork({ ...ctx, db: ctx.db.withPlugin(hold) });
		const done = reader.idle();
		try {
			await hold.reached;
			expect((await getCardDetail(ctx.db, id)).imageRev).toBe(manual.imageRev);
			await deleteCard(ctx, id, "owner");
			await expect(copy("manual.zip")).rejects.toMatchObject({
				code: "conflict",
				details: { reason: "restore_busy", work: "card.read" },
			});
			// Exercise the image guard independently, even if a lower-level replay
			// bypassed installation admission while the provider answer was in flight.
			await restoreBackup(ctx, join(original.dataDir, "manual.zip"), {
				schemaVersion: schemaVersion(ctx.dialect),
			});
			hold.release();
			await done;
			const after = await getCardDetail(ctx.db, id);
			expect(after.images).toEqual(manual.images);
			expect(after.printedFaces).toEqual(manual.printedFaces);
		} finally {
			hold.release();
			await done;
			await reader.stop();
		}
	});
});

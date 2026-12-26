import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import sharp from "sharp";
import { createCard, draftOf, loadCardRow } from "../../src/server/domain/cards.ts";
import { type CardWork, createCardWork } from "../../src/server/domain/pipeline.ts";
import { identityCardSheet, renderIdentityCard, scanSheet } from "../../src/server/domain/print.ts";
import { createFaceEngine } from "../../src/server/face/engine.ts";
import type { FaceEngine } from "../../src/server/face/types.ts";
import { detectCardQuad } from "../../src/server/imaging/detect.ts";
import { normalizePhoto } from "../../src/server/imaging/normalize.ts";
import { generateScene } from "../../src/server/imaging/synthetic.ts";
import { warpCard } from "../../src/server/imaging/warp.ts";
import { cardSvgToPng } from "../../src/server/print/card-png.ts";
import {
	cardSheetQuerySchema,
	cardSvgQuerySchema,
	scanSheetQuerySchema,
} from "../../src/shared/api.ts";
import { AppError } from "../../src/shared/errors.ts";
import { emptyExtraction } from "../../src/shared/extraction.ts";
import { renderTestCard } from "../../test/helpers/images.ts";
import { createTestRuntime, type TestRuntime } from "../../test/helpers/runtime.ts";
import { MOCK_API_KEY, startMockUpstream } from "../mock-upstream/server.ts";
import { seedPeople, storeCards } from "./data.ts";
import type { Bench } from "./harness.ts";

export async function cards(bench: Bench) {
	const runtime = await createTestRuntime();
	try {
		const { ctx } = runtime;
		const person = await seedPeople(runtime, 1);
		const role = person.identities.find((r) => r.isPrimary);
		if (!role) throw new AppError("internal", "Missing primary role");
		const svgQuery = cardSvgQuerySchema.parse({});
		const sheetQuery = cardSheetQuerySchema.parse({});
		const { svg } = await bench.time(
			"Digital card SVG",
			() => renderIdentityCard(ctx, person.id, role.id, svgQuery),
			{ bytes: (v) => Buffer.byteLength(v.svg) },
		);
		for (const dpi of [300, 600]) {
			await bench.time(`SVG to PNG, ${dpi} dpi`, () => cardSvgToPng(svg, dpi), {
				bytes: (v) => v.byteLength,
			});
		}
		await bench.time(
			"Card sheet PDF",
			() => identityCardSheet(ctx, person.id, role.id, sheetQuery),
			{ bytes: (v) => v.pdf.byteLength },
		);
		const ids = await storeCards(runtime, 10);
		const scans = scanSheetQuerySchema.parse({ cards: ids.join(",") });
		await bench.time("Scan sheet PDF", () => scanSheet(ctx, scans), {
			size: "10 cards",
			bytes: (v) => v.pdf.byteLength,
		});
	} finally {
		await runtime.dispose();
	}
}

export async function imaging(bench: Bench) {
	const { image } = await generateScene({
		width: 3000,
		height: 2250,
		seed: 42,
		background: "wood",
		shadow: false,
	});
	await bench.time(
		"Normalize + outline + warp",
		async () => {
			const { bytes } = await normalizePhoto(image);
			const { quad, method } = await detectCardQuad(bytes);
			if (method === "full-frame") throw new AppError("internal", "No card outline detected");
			return warpCard(bytes, quad);
		},
		{ bytes: (v) => v.bytes.byteLength },
	);
}

export async function faces(bench: Bench) {
	const root = resolve(import.meta.dirname, "../..");
	const modelDir = resolve(root, process.env.MYNETWORK_MODEL_DIR || "models");
	const portrait = await readFile(resolve(root, "test/fixtures/faces/abraham-lincoln-1.jpg"));
	// Pad the landscape frame to preserve the portrait's proportions.
	const enlarged = await sharp(portrait).resize(4096, 3072, { fit: "contain" }).jpeg().toBuffer();
	let current: FaceEngine | undefined;
	try {
		const engine = await bench.time(
			"Engine start",
			async () => {
				current = await createFaceEngine({ modelDir });
				return current;
			},
			{
				before: async () => {
					await current?.close();
					current = undefined;
				},
			},
		);
		async function detect(input: Buffer) {
			const [face] = await engine.detect(input);
			if (!face) throw new AppError("internal", "Portrait face not detected");
			return face;
		}
		await bench.time("Detect 606×800", () => detect(portrait));
		await bench.time("Detect + embed 606×800", async () =>
			engine.embed(portrait, await detect(portrait)),
		);
		await bench.time("Detect + embed 4096×3072", async () =>
			engine.embed(enlarged, await detect(enlarged)),
		);
	} finally {
		await current?.close();
	}
}

export async function pipeline(bench: Bench) {
	const answer = emptyExtraction();
	answer.person.name = { local: "林星羽", latin: "Mivo Quill" };
	answer.identities.push({
		organization: { local: "星雲工坊", latin: "Nebula Studio" },
		organizationKind: "company",
		department: { local: "", latin: "" },
		titles: [{ local: "設計師", latin: "Designer" }],
		contacts: [],
	});
	const front = await renderTestCard({
		lines: ["林星羽 Mivo Quill", "星雲工坊 Nebula Studio", "設計師 Designer"],
	});
	const mock = await startMockUpstream().catch((cause: unknown) => {
		throw new AppError("not_configured", "Cannot start the loopback AI mock on 127.0.0.1", {
			cause,
		});
	});
	let runtime: TestRuntime;
	let worker: CardWork;
	try {
		await bench.time(
			"Upload → prepare → read → draft",
			async () => {
				const { id } = await createCard(runtime.ctx, { front }, "owner");
				await worker.idle();
				const card = await loadCardRow(runtime.ctx.db, id);
				if (
					mock.control.requests.length !== 1 ||
					card.process_status !== "ready" ||
					card.extraction_status !== "done" ||
					card.draft_source !== "ai" ||
					draftOf(card).person.name.latin !== answer.person.name.latin
				) {
					throw new AppError(
						"internal",
						card.process_error || card.extraction_error || "Missing mock-backed draft",
					);
				}
			},
			{
				before: async () => {
					mock.control.reset();
					mock.control.defaultValue = answer;
					runtime = await createTestRuntime({
						MYNETWORK_AI_PROVIDER: "openai-compatible",
						MYNETWORK_AI_MODEL: "mock-gpt-small",
						MYNETWORK_AI_API_KEY: MOCK_API_KEY,
						MYNETWORK_AI_BASE_URL: mock.url,
					});
					worker = createCardWork(runtime.ctx);
					runtime.ctx.onClose(() => worker.stop());
					try {
						await worker.start();
						await worker.idle();
					} catch (error) {
						await runtime.dispose();
						throw error;
					}
				},
				after: () => runtime.dispose(),
			},
		);
	} finally {
		await mock.close();
	}
}

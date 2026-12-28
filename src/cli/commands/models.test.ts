import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { seedCalibration } from "../../../test/helpers/calibration.ts";
import { cliDir, cliStorage, haveModels, installed, runCli } from "../../../test/helpers/cli.ts";
import { embedding } from "../../../test/helpers/faces.ts";
import { createTestRuntime } from "../../../test/helpers/runtime.ts";
import { chunk } from "../../server/db/util.ts";
import { embeddingToBytes } from "../../server/domain/faces.ts";
import { FACE_MODEL_ID } from "../../server/face/models.ts";
import { newId } from "../../shared/ids.ts";
import { modelCommands } from "./models.ts";

const args = ["models", "calibrate"];
const manual = { MYNETWORK_FACE_MODELS: "manual", MYNETWORK_MODEL_DIR: installed };
it("refuses disabled or incomplete models before checking the local database", async () => {
	const dir = await cliDir();
	for (const env of [
		{ MYNETWORK_FACE_MODELS: "off", MYNETWORK_MODEL_DIR: installed },
		{ ...manual, MYNETWORK_MODEL_DIR: dir },
	]) {
		await runCli(modelCommands, dir, args, env, {
			code: "not_configured",
			message: "Face models are not ready. Check mynetwork models status.",
		});
	}
});

describe.skipIf(!haveModels)("with verified models", () => {
	it("refuses calibration without creating a missing local database", async () => {
		const dir = await cliDir();
		await runCli(modelCommands, dir, args, manual, {
			code: "not_configured",
			message: "No local database. Set up My Network first.",
		});
		expect(existsSync(join(dir, "my-network.db"))).toBe(false);
	});

	it("prints absent and measured scores, recommendations and both threshold failures", async ({
		onTestFinished,
	}) => {
		const runtime = await createTestRuntime();
		onTestFinished(() => runtime.dispose());
		const { ctx, dataDir } = runtime;
		const report = async () =>
			(await runCli(modelCommands, dataDir, args, { ...manual, ...cliStorage(dataDir) })).stdout;
		expect(await report()).toContain("Same-person pairs: 0 (all), min / median / max: — / — / —");
		const id = await seedCalibration(ctx, FACE_MODEL_ID);
		const measured = await report();
		expect(measured).toContain(
			"Same-person pairs: 8 (all), min / median / max: 0.5000 / 1.0000 / 1.0000",
		);
		expect(measured).toContain(
			"Different-person pairs: 128 of 128, min / median / max: 0.0000 / 0.0000 / 0.5571",
		);
		expect(measured.at(-1)).toBe("Suggested candidate 0.5, prompt 0.56");
		const other = await ctx.db
			.updateTable("face")
			.set({ embedding: embeddingToBytes(embedding({ 0: 1 })) })
			.where("id", "=", id)
			.returningAll()
			.executeTakeFirstOrThrow();
		expect((await report()).at(-1)).toBe("No suggestion. Even 0.60 has false matches.");
		await ctx.db
			.insertInto("face")
			.values({ ...other, id: newId(), embedding: embeddingToBytes(embedding({ 60: 1 })) })
			.execute();
		expect((await report()).at(-1)).toBe(
			"No suggestion. Even 0.30 misses too many same-person pairs.",
		);
	});

	it("explains nearest and seeded random pairs when calibration samples a large set", async ({
		onTestFinished,
	}) => {
		const runtime = await createTestRuntime();
		onTestFinished(() => runtime.dispose());
		const { ctx, dataDir } = runtime;
		await seedCalibration(ctx, FACE_MODEL_ID);
		const faces = await ctx.db.selectFrom("face").selectAll().orderBy("id").execute();
		// Every cross-person score ties. Each face chooses the first face outside its group.
		const rows = faces.flatMap((face) =>
			Array.from({ length: 29 }, () => ({ ...face, id: newId() })),
		);
		for (const batch of chunk(rows)) await ctx.db.insertInto("face").values(batch).execute();
		await ctx.db
			.updateTable("face")
			.set({ embedding: embeddingToBytes(embedding({ 0: 1 })) })
			.execute();
		const { stdout } = await runCli(modelCommands, dataDir, args, {
			...manual,
			...cliStorage(dataDir),
		});
		expect(stdout).toContain(
			"Closest other person per face (509 pairs) plus 10000 random pairs (seed 731), overlaps counted once.",
		);
	});
});

import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import {
	createTestRuntime,
	openSecondDatabase,
	type TestRuntime,
} from "../../test/helpers/runtime.ts";
import { AppError } from "../shared/errors.ts";
import { createRuntime } from "./bootstrap.ts";
import { loadConfig } from "./config.ts";
import { fixedFaceProvision } from "./face/provision.ts";

let runtime: TestRuntime;
beforeEach(async () => {
	runtime = await createTestRuntime();
	return () => runtime.dispose();
});

it("rejects a malformed MYNETWORK_MASTER_KEY before opening storage", async () => {
	await runtime.close();
	const config = loadConfig({ MYNETWORK_MASTER_KEY: "short" }, { dataDir: runtime.dataDir });
	const database = vi.fn(() => openSecondDatabase(runtime.dataDir));
	await expect(createRuntime(config, { database })).rejects.toMatchObject({
		name: "AppError",
		code: "bad_request",
		message: "MYNETWORK_MASTER_KEY must be 32 bytes encoded as base64",
	});
	expect(database).not.toHaveBeenCalled();
});

it("rejects a damaged master.key before opening storage", async () => {
	await runtime.close();
	const file = join(runtime.dataDir, "master.key");
	await writeFile(file, "short");
	const database = vi.fn(() => openSecondDatabase(runtime.dataDir));
	await expect(createRuntime(runtime.config, { database })).rejects.toMatchObject({
		name: "AppError",
		code: "internal",
		message: `${file} is damaged: it does not hold a 32-byte key`,
	});
	expect(database).not.toHaveBeenCalled();
});

it("closes resources in reverse order without masking a startup error", async () => {
	const database = await openSecondDatabase(runtime.dataDir);
	using closeDatabase = vi.spyOn(database, "close");
	const failure = new AppError("internal", "Could not subscribe to model changes");
	const faceModels = fixedFaceProvision(null, runtime.config.modelDir);
	using closeFaces = vi.spyOn(faceModels, "close");
	faceModels.onChange = () => {
		throw failure;
	};
	const closeBlobs = vi.fn(async () => {
		throw new Error("Could not close the blob store");
	});
	const blobs = Object.assign(runtime.ctx.blobs, { close: closeBlobs });
	const warn = vi.fn();
	await expect(
		createRuntime(runtime.config, {
			database: async () => database,
			blobs,
			faceModels,
			log: { ...runtime.ctx.log, warn },
		}),
	).rejects.toBe(failure);
	expect(closeFaces).toHaveBeenCalledBefore(closeBlobs);
	expect(closeBlobs).toHaveBeenCalledBefore(closeDatabase);
	expect(closeDatabase).toHaveBeenCalledOnce();
	expect(warn).toHaveBeenCalledOnce();
});

it("runs shutdown hooks once before closing imaging and storage even if a hook fails", async () => {
	const { ctx, database } = runtime;
	using warn = vi.spyOn(ctx.log, "warn");
	using closeDatabase = vi.spyOn(database, "close");
	const hook = vi.fn();
	ctx.onClose(async () => {
		hook(ctx.imaging.closed);
		throw new Error("Could not remove temporary files");
	});
	await runtime.close();
	await runtime.close();
	expect(hook).toHaveBeenCalledExactlyOnceWith(false);
	expect(warn).toHaveBeenCalledOnce();
	expect(ctx.imaging.closed).toBe(true);
	expect(closeDatabase).toHaveBeenCalledOnce();
});

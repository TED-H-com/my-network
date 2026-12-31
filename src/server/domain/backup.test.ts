import { createWriteStream } from "node:fs";
import { join } from "node:path";
import { TransactionBuilder } from "kysely";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { renderTestCard } from "../../../test/helpers/images.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { createApiToken, listApiTokens } from "../auth/tokens.ts";
import { saveBlob } from "../blobs/blobs.ts";
import { appVersion } from "../version.ts";
import { restoreInstallationBackup, schemaVersion, writeInstallationBackup } from "./backup.ts";
import { createCard } from "./cards.ts";
import { deleteCard, sweepUnreferencedBlobs } from "./lifecycle.ts";
import { createCardWork } from "./pipeline.ts";
import { readSetting, resolveLlmSettings, saveAiSettings } from "./settings.ts";
import { createTag, deleteTag, listTags, seedDefaultTags } from "./tags.ts";

const at = "2026-12-26T17:10:00.000Z";
let source: TestRuntime;
let target: TestRuntime;
let path: string;

beforeEach(async () => {
	source = await createTestRuntime({}, { now: () => new Date(at) });
	target = await createTestRuntime();
	path = join(source.dataDir, "backup.zip");
});
afterEach(async () => {
	await Promise.all([source.dispose(), target.dispose()]);
});

it("sweeps only old unclaimed pictures and reports missing referenced bytes", async () => {
	const { ctx } = source;
	const old = await saveBlob({ blobs: ctx.blobs, now: () => new Date("2026-12-25") }, ctx.db, {
		bytes: await renderTestCard({ lines: ["Old"] }),
		mime: "image/jpeg",
	});
	const recent = await saveBlob(ctx, ctx.db, {
		bytes: await renderTestCard({ lines: ["New"] }),
		mime: "image/jpeg",
	});
	await createCard(ctx, { front: await renderTestCard() });
	const { original_sha } = await ctx.db
		.selectFrom("card_image")
		.select("original_sha")
		.executeTakeFirstOrThrow();
	await ctx.blobs.delete(original_sha);
	const manifest = await writeInstallationBackup(ctx, createWriteStream(path));
	expect(manifest).toMatchObject({
		appVersion: appVersion(),
		createdAt: at,
		schemaVersion: schemaVersion(ctx.dialect),
		missingBlobs: [original_sha],
	});
	expect(await ctx.blobs.exists(old)).toBe(false);
	expect(await ctx.blobs.exists(recent)).toBe(true);
	expect(await restoreInstallationBackup(target.ctx, path)).toMatchObject({
		missingBlobs: 1,
		aiKeyCleared: false,
	});
});

it("preserves consumed capture keys across deletion, blob cleanup and installation restore", async () => {
	const front = await renderTestCard();
	for (const [ctx, clientKey] of [
		[source.ctx, "source-key"],
		[target.ctx, "local-key"],
	] as const) {
		const { id } = await createCard(ctx, { front, clientKey });
		await deleteCard(ctx, id, "owner");
		const later = new Date(ctx.now().getTime() + 2 * 60 * 60 * 1000);
		const swept = await sweepUnreferencedBlobs({ ...ctx, now: () => later });
		expect(swept.blobs).toBeGreaterThan(0);
		expect(await ctx.db.selectFrom("blob").selectAll().execute()).toEqual([]);
	}
	await writeInstallationBackup(source.ctx, createWriteStream(path));
	// Deletion leaves preparation queued. Its attempt should find no card.
	await expect(restoreInstallationBackup(target.ctx, path)).rejects.toMatchObject({
		code: "conflict",
		details: { reason: "restore_busy", work: "card.prepare" },
	});
	const worker = createCardWork(target.ctx);
	try {
		await worker.idle();
	} finally {
		await worker.stop();
	}
	const report = await restoreInstallationBackup(target.ctx, path);
	expect(report.rows.capture_key).toBe(1);
	for (const clientKey of ["source-key", "local-key"]) {
		await expect(createCard(target.ctx, { front, clientKey })).rejects.toMatchObject({
			code: "conflict",
			details: { reason: "capture_deleted" },
		});
	}
	expect(await target.ctx.db.selectFrom("blob").selectAll().execute()).toEqual([]);
});

it("replaces fresh defaults with the owner's tag set, keeps local tokens and adds source tokens", async () => {
	const { ctx } = source;
	await seedDefaultTags(ctx.db, at);
	await seedDefaultTags(target.ctx.db, at);
	const friend = (await listTags(ctx.db)).find((tag) => tag.name === "朋友");
	if (!friend) throw new Error("Expected a seeded friend tag");
	await deleteTag(ctx, friend.id, "owner");
	await createTag(ctx, { name: "投資人", category: "relationship" }, "owner");
	const from = await createApiToken(ctx.db, at, { name: "source", scope: "write" });
	const local = await createApiToken(target.ctx.db, at, { name: "local", scope: "read" });
	await writeInstallationBackup(ctx, createWriteStream(path));
	const events: unknown[] = [];
	target.ctx.events.subscribe((event) => events.push(event));
	const report = await restoreInstallationBackup(target.ctx, path);
	expect(report.rows.api_token).toBe(1);
	expect((await listApiTokens(target.ctx.db)).map((t) => t.id).sort()).toEqual(
		[from.view.id, local.view.id].sort(),
	);
	await seedDefaultTags(target.ctx.db, at);
	expect(await listTags(target.ctx.db)).toEqual(await listTags(ctx.db));
	expect(events).toEqual([{ type: "system" }]);
});

it.each([true, false])("retains only a readable AI key (same key: %s)", async (same) => {
	const ai = {
		provider: "openai",
		model: "example",
		baseUrl: "https://provider.example",
		apiKey: "sample-key",
	} as const;
	await saveAiSettings(source.ctx, ai);
	if (same) target.ctx.masterKey = source.ctx.masterKey;
	await writeInstallationBackup(source.ctx, createWriteStream(path));
	const report = await restoreInstallationBackup(target.ctx, path);
	expect(report.aiKeyCleared).toBe(!same);
	expect(await resolveLlmSettings(target.ctx)).toEqual({ ...ai, apiKey: same ? ai.apiKey : "" });
	const original = await readSetting(source.ctx.db, "ai");
	expect((await readSetting(target.ctx.db, "ai")).apiKeyEncrypted).toBe(
		same ? original.apiKeyEncrypted : null,
	);
});

it.each([null, "https://other.example"])(
	"keeps a readable local AI key with its own endpoint when restoring from %s",
	async (baseUrl) => {
		const local = { provider: "openai", model: "local", baseUrl: null, apiKey: "working" } as const;
		await saveAiSettings(target.ctx, local);
		await saveAiSettings(source.ctx, {
			...local,
			model: "other",
			baseUrl,
			apiKey: "foreign",
		});
		await writeInstallationBackup(source.ctx, createWriteStream(path));
		const report = await restoreInstallationBackup(target.ctx, path);
		expect.soft(report.aiKeyCleared).toBe(false);
		expect(await resolveLlmSettings(target.ctx)).toEqual({
			...local,
			model: baseUrl === null ? "other" : "local",
		});
	},
);

it("restores with default write isolation and counts every omitted picture", async () => {
	await createCard(source.ctx, { front: await renderTestCard() });
	const manifest = await writeInstallationBackup(source.ctx, createWriteStream(path), {
		includePhotos: false,
	});
	const count = manifest.tables.find((table) => table.name === "blob")?.rows;
	expect(count).toBeGreaterThan(0);
	using isolation = vi.spyOn(TransactionBuilder.prototype, "setIsolationLevel");
	const report = await restoreInstallationBackup(target.ctx, path);
	expect.soft(isolation).not.toHaveBeenCalled();
	expect(report).toMatchObject({
		picturesIncluded: false,
		missingBlobs: count,
		blobsWritten: 0,
		blobsSkipped: 0,
	});
});

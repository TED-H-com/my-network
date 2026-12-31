import { beforeEach, expect, it, vi } from "vitest";
import { ZipFile } from "yazl";
import { insertPhoto } from "../../../../test/helpers/faces.ts";
import { signedInApp, type TestClient } from "../../../../test/helpers/http.ts";
import { createTestRuntime, type TestRuntime } from "../../../../test/helpers/runtime.ts";
import { createApiToken } from "../../auth/tokens.ts";
import { MAX_BLOB } from "../../backup/format.ts";
import { BACKUP_TABLES } from "../../backup/tables.ts";
import { configureSchedule, scheduledBackups } from "../../domain/scheduled-backups.ts";

// Exercise the real encoder with small limits instead of creating millions of pictures.
const limits = vi.hoisted(() => ({ entries: Infinity, manifest: Infinity, row: Infinity }));
vi.mock("../../backup/format.ts", async (original) => ({
	...(await original<typeof import("../../backup/format.ts")>()),
	get MAX_ENTRIES() {
		return limits.entries;
	},
	get MAX_MANIFEST() {
		return limits.manifest;
	},
	get MAX_LINE() {
		return limits.row;
	},
}));

const check = "/api/backup/preflight";
const download = "/api/backup";
let runtime: TestRuntime;
let client: TestClient;
beforeEach(async () => {
	runtime = await createTestRuntime();
	client = await signedInApp(runtime);
	return async () => {
		limits.entries = limits.manifest = limits.row = Infinity;
		await runtime.dispose();
	};
});

it("requires a same-origin owner and validates the picture selection before preflight", async () => {
	const { token } = await createApiToken(runtime.ctx.db, runtime.ctx.now().toISOString(), {
		name: "writer",
		scope: "write",
	});
	using snapshot = vi.spyOn(runtime.ctx, "withSnapshot");
	expect((await client.anonymous(check)).status).toBe(401);
	expect(
		(await client.anonymous(check, { headers: { Authorization: `Bearer ${token}` } })).status,
	).toBe(403);
	expect(
		(await client.request(check, { headers: { "Sec-Fetch-Site": "cross-site" } })).status,
	).toBe(403);
	expect((await client.request(`${check}?photos=no`)).status).toBe(400);
	expect(snapshot).not.toHaveBeenCalled();
});

it("rejects a cancelled preflight without opening the snapshot", async () => {
	using snapshot = vi.spyOn(runtime.ctx, "withSnapshot");
	const response = await client.request(check, { signal: AbortSignal.abort() });
	expect(response.status).toBe(400);
	expect(snapshot).not.toHaveBeenCalled();
});

it("checks a fresh snapshot without opening pictures or starting a ZIP and rechecks on download", async () => {
	const { ctx } = runtime;
	await insertPhoto(ctx, { shade: 41 });
	using get = vi.spyOn(ctx.blobs, "get");
	using stream = vi.spyOn(ZipFile.prototype, "addReadStream");
	await ctx.db.updateTable("blob").set({ size: MAX_BLOB }).execute();
	const setTimeout = vi.fn();
	const result = await client.app.request(
		check,
		{ headers: { Cookie: client.cookie } },
		{ incoming: { socket: { setTimeout } } },
	);
	expect(setTimeout).toHaveBeenCalledWith(0);
	expect(result.status).toBe(204);
	expect(result.headers.get("cache-control")).toBe("no-store");
	expect(result.body).toBeNull();
	await ctx.db
		.updateTable("blob")
		.set({ size: MAX_BLOB + 1 })
		.execute();
	expect((await client.request(download)).status).toBe(413);
	expect((await client.request(check)).status).toBe(413);
	expect((await client.request(`${check}?photos=0`)).status).toBe(204);
	expect(get).not.toHaveBeenCalled();
	expect(stream).not.toHaveBeenCalled();
});

it.each([
	["backup_expanded_size", 400, { maxBytes: 4 * 1024 ** 2 }],
	["backup_picture_size", 413, { maxBytes: MAX_BLOB }],
	["backup_entry_count", 413, { limit: BACKUP_TABLES.length + 1 }],
	["backup_manifest_size", 413, { maxBytes: 1024 }],
	["backup_row_size", 413, { maxBytes: 32 }],
] as const)(
	"preflight and download refuse %s alike before the first entry",
	async (reason, status, details) => {
		const { ctx } = runtime;
		await insertPhoto(ctx, { shade: 42 });
		if (reason === "backup_expanded_size") {
			runtime.config.maxRestoreBytes = 1024 ** 2;
			await ctx.db
				.updateTable("blob")
				.set({ size: 4 * 1024 ** 2 })
				.execute();
		}
		if (reason === "backup_picture_size")
			await ctx.db
				.updateTable("blob")
				.set({ size: MAX_BLOB + 1 })
				.execute();
		if (reason === "backup_entry_count") limits.entries = details.limit;
		if (reason === "backup_manifest_size") limits.manifest = details.maxBytes;
		if (reason === "backup_row_size") limits.row = details.maxBytes;
		using stream = vi.spyOn(ZipFile.prototype, "addReadStream");
		for (const path of [check, download]) {
			const response = await client.request(`${path}?photos=1`);
			expect(response.status).toBe(status);
			expect(response.headers.has("Content-Disposition")).toBe(false);
			expect(await response.json()).toMatchObject({
				error: {
					code: status === 400 ? "bad_request" : "payload_too_large",
					details: { reason, ...details },
				},
			});
			expect(stream).not.toHaveBeenCalled();
		}
		if (status !== 413) return;
		await configureSchedule(ctx, {
			enabled: true,
			includePhotos: true,
			base: null,
			retentionAccepted: true,
		});
		await scheduledBackups(ctx).run();
		runtime = await runtime.reopen();
		const expected = {
			outcome: "failed",
			code: "payload_too_large",
			reason,
			...details,
			removed: [],
		};
		expect.soft((await scheduledBackups(runtime.ctx).status()).lastAttempt).toMatchObject(expected);
		const owner = await signedInApp(runtime);
		const manual = await owner.request("/api/settings/scheduled-backups/run", { method: "POST" });
		expect.soft(manual.status).toBe(413);
		expect
			.soft(await manual.json())
			.toMatchObject({ error: { code: "payload_too_large", details: { reason, ...details } } });
		expect((await scheduledBackups(runtime.ctx).status()).lastAttempt).toMatchObject(expected);
	},
);

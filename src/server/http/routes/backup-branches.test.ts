import { mkdir, rename, symlink } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { signedInApp } from "../../../../test/helpers/http.ts";
import { createTestRuntime } from "../../../../test/helpers/runtime.ts";
import { backupInspectionSchema } from "../../../shared/api.ts";
import { createLogger } from "../../log.ts";

it.for(["expired", "replaced"])(
	"logs failed removal of the %s inspection without reviving the upload",
	async (kind) => {
		const logs: string[] = [];
		let time = Date.parse("2026-12-27T00:00:00Z");
		const runtime = await createTestRuntime(
			{},
			{ now: () => new Date(time), log: createLogger("error", (line) => logs.push(line)) },
		);
		try {
			const client = await signedInApp(runtime);
			const bytes = await (await client.request("/api/backup")).arrayBuffer();
			const inspect = async () => {
				const response = await client.request("/api/backup/inspect", {
					method: "POST",
					headers: { "Content-Type": "application/zip" },
					body: bytes,
				});
				expect(response.status).toBe(200);
				expect(response.headers.get("Cache-Control")).toBe("no-store");
				return backupInspectionSchema.parse(await response.json());
			};
			const dir = join(runtime.dataDir, "uploads");
			await mkdir(dir);
			vi.stubEnv("TMPDIR", dir);
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			const { uploadId } = await inspect();
			// Simulate a storage mount becoming inaccessible. Only this test's private paths are affected.
			vi.stubEnv("TMPDIR", runtime.dataDir);
			await rename(dir, `${dir}-offline`);
			await symlink(dir, dir);
			if (kind === "expired") {
				time += 30 * 60_000;
				await vi.advanceTimersByTimeAsync(30 * 60_000);
			} else {
				expect((await inspect()).uploadId).not.toBe(uploadId);
			}
			const restore = await client.request("/api/backup/restore", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ uploadId }),
			});
			expect(restore.status).toBe(404);
			expect(restore.headers.get("Cache-Control")).toBe("no-store");
			expect(await restore.json()).toMatchObject({
				error: {
					code: "not_found",
					message:
						kind === "expired"
							? "Backup upload not found or expired"
							: "A newer inspection replaced this upload. Inspect the backup again.",
				},
			});
			await runtime.close();
			expect(logs.map((line) => JSON.parse(line))).toMatchObject([
				{
					level: "error",
					message: `Could not remove ${kind} backup`,
					error: { message: expect.stringContaining("ELOOP") },
				},
			]);
		} finally {
			vi.useRealTimers();
			vi.unstubAllEnvs();
			await runtime.dispose();
		}
	},
);

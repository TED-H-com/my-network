import { afterEach, expect, it, vi } from "vitest";
import { inspection } from "../../../test/helpers/backup.ts";
import { translate } from "../i18n/index.tsx";
import { inspectBackup, preflightBackup, refreshImportLinks, restoreBackup } from "./admin.ts";
import { ApiError, advanceSession, SESSION_EXPIRED } from "./client.ts";
import { errorText } from "./errors.ts";

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

function backupUpload(path: string, httpStatus: number, body: unknown) {
	const input = {
		signal: new AbortController().signal,
		file: new File(["abc"], "test.zip"),
		progress: vi.fn(),
	};
	class UploadRequest {
		status = httpStatus;
		response = body;
		upload: { onprogress?: (event: Partial<ProgressEvent>) => void } = {};
		onload?: () => void;
		onloadend?: () => void;
		open(method: string, url: string) {
			expect([method, url]).toEqual(["POST", path]);
		}
		send(body: FormData) {
			expect(body.get("backup")).toBe(input.file);
			this.upload.onprogress?.({ lengthComputable: true, loaded: 5, total: 10 });
			queueMicrotask(() => {
				this.onload?.();
				this.onloadend?.();
			});
		}
	}
	vi.stubGlobal("XMLHttpRequest", UploadRequest);
	return input;
}

it("a late backup upload 401 leaves the newer session alone", async () => {
	const events = new EventTarget();
	const expire = vi.fn();
	events.addEventListener(SESSION_EXPIRED, expire);
	vi.stubGlobal("window", events);
	const input = backupUpload("/api/backup/inspect", 401, null);
	const pending = inspectBackup(input);
	advanceSession();
	await expect(pending).rejects.toMatchObject({ status: 401, code: "unauthorized" });
	expect(expire).not.toHaveBeenCalled();
	await expect(inspectBackup(input)).rejects.toMatchObject({ status: 401 });
	expect(expire).toHaveBeenCalledOnce();
});

it.each(["inspect", "restore"])("localizes a malformed backup %s reply", async (action) => {
	vi.spyOn(console, "error").mockImplementation(() => {});
	const input = backupUpload(`/api/backup/${action}`, 200, {});
	// A manifest without an upload ID sends the file again on restore.
	const pending =
		action === "inspect"
			? inspectBackup(input)
			: restoreBackup(input, { manifest: inspection.manifest, uploadId: null, expiresAt: null });
	const error = await pending.catch((error: unknown) => error);
	expect(error).toMatchObject({ code: "unexpected_reply", status: 200, reason: null });
	expect.assert(error instanceof ApiError);
	for (const language of ["zh-TW", "en"] as const) {
		const t = translate.bind(null, language);
		expect(errorText(t, error)).toBe(t("errors.unexpectedReply"));
	}
});

it("stages the file with progress and commits via JSON without uploading a second time", async () => {
	const input = backupUpload("/api/backup/inspect", 200, {
		...inspection.manifest,
		uploadId: inspection.uploadId,
		expiresAt: inspection.expiresAt,
		upgradeTo: "2",
	});
	const staged = await inspectBackup(input);
	expect(staged).toMatchObject({
		uploadId: inspection.uploadId,
		expiresAt: inspection.expiresAt,
		upgradeTo: "2",
		manifest: { schemaVersion: "1" },
	});
	expect(input.progress).toHaveBeenCalledWith(50);
	const report = {
		createdAt: inspection.manifest.createdAt,
		appVersion: "1",
		rows: { person: 1 },
		blobsWritten: 0,
		blobsSkipped: 0,
		missingBlobs: 0,
		picturesIncluded: false,
		aiKeyCleared: true,
		googleCredentialsCleared: false,
	};
	const send = vi.fn(async () => Response.json(report));
	vi.stubGlobal("fetch", send);
	expect(await restoreBackup(input, staged)).toEqual(report);
	expect(send).toHaveBeenCalledWith(
		"/api/backup/restore",
		expect.objectContaining({
			body: JSON.stringify({ uploadId: inspection.uploadId }),
			method: "POST",
		}),
	);
	await expect(inspectBackup({ ...input, signal: AbortSignal.abort() })).rejects.toMatchObject({
		name: "AbortError",
	});
});

it("rechecks 501 visible import positions in order without exceeding 500 per request", async () => {
	const rows = Array.from({ length: 501 }, (_, i) => ({
		position: i + 1,
		personId: null,
		reason: "deleted" as const,
	}));
	const sizes: number[] = [];
	vi.stubGlobal("fetch", async (path: string, init: RequestInit) => {
		expect(path).toBe("/api/import/report");
		const batch = JSON.parse(String(init.body));
		sizes.push(batch.length);
		return Response.json(batch);
	});
	expect(await refreshImportLinks(rows)).toEqual(rows);
	expect(sizes).toEqual([500, 1]);
});

it.each([true, false])(
	"only a 204 preflight yields the matching download URL (photos %s)",
	async (photos) => {
		const send = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(Response.json({}))
			.mockResolvedValueOnce(
				Response.json({ error: { code: "busy", message: "Busy" } }, { status: 503 }),
			)
			.mockResolvedValueOnce(new Response(null, { status: 204 }));
		vi.stubGlobal("fetch", send);
		await expect(preflightBackup(photos)).rejects.toMatchObject({ code: "unexpected_reply" });
		await expect(preflightBackup(photos)).rejects.toMatchObject({ code: "busy" });
		const query = photos ? "photos=1" : "photos=0";
		expect(await preflightBackup(photos)).toBe(`/api/backup?${query}`);
		expect(send.mock.calls.map(([path]) => path)).toEqual(
			Array(3).fill(`/api/backup/preflight?${query}`),
		);
	},
);

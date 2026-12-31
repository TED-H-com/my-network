import { createReadStream, createWriteStream } from "node:fs";
import { open, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { Command } from "commander";
import { beforeEach, expect, it, vi } from "vitest";
import { ZipFile } from "yazl";
import { insertPhoto } from "../../../test/helpers/faces.ts";
import { signedInApp } from "../../../test/helpers/http.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { backupCommands } from "../../cli/commands/backup.ts";
import * as common from "../../cli/common.ts";
import { writeInstallationBackup } from "../domain/backup.ts";
import * as format from "./format.ts";
import { BACKUP_TABLES, openVerifiedBackup } from "./index.ts";

vi.mock("node:fs", async (original) => {
	const fs = await original<typeof import("node:fs")>();
	return {
		...fs,
		createReadStream: vi.fn(fs.createReadStream),
		createWriteStream: vi.fn(fs.createWriteStream),
	};
});
vi.mock("node:fs/promises", async (original) => {
	const fs = await original<typeof import("node:fs/promises")>();
	return { ...fs, open: vi.fn(fs.open), writeFile: vi.fn(fs.writeFile) };
});

let runtime: TestRuntime;
beforeEach(async () => {
	runtime = await createTestRuntime();
	await insertPhoto(runtime.ctx, { shade: 27 });
	await insertPhoto(runtime.ctx, { shade: 84 });
	return () => runtime.dispose();
});

it("creates only the table spool and delivers ZIP bytes before reading pictures", async () => {
	const { ctx } = runtime;
	const output = new PassThrough();
	const first = vi.fn();
	output.once("data", first);
	using get = vi.spyOn(ctx.blobs, "get");
	vi.clearAllMocks();
	await writeInstallationBackup(ctx, output);
	expect(first).toHaveBeenCalledOnce();
	expect(get).toHaveBeenCalledTimes(2);
	expect(first).toHaveBeenCalledBefore(get);
	expect(createWriteStream).toHaveBeenCalledOnce();
	expect(createWriteStream).toHaveBeenCalledWith(expect.stringMatching(/tables\.ndjson$/), {
		flags: "wx",
		mode: 0o600,
	});
	expect(open).not.toHaveBeenCalled();
	expect(writeFile).not.toHaveBeenCalled();
});

it.each([32, 48 * 1024])(
	"avoids redundant compression trials without changing the method for a %i-byte setting",
	async (length) => {
		const { ctx, dataDir } = runtime;
		await ctx.db
			.insertInto("setting")
			.values({
				key: "test",
				value_json: JSON.stringify("a".repeat(length)),
				updated_at: ctx.now().toISOString(),
			})
			.execute();
		const file = join(dataDir, "out.zip");
		vi.mocked(createReadStream).mockClear();
		await writeInstallationBackup(ctx, createWriteStream(file));
		const reads = vi
			.mocked(createReadStream)
			.mock.calls.filter(([path]) => String(path).endsWith("tables.ndjson"));
		const archive = await openVerifiedBackup(file);
		try {
			// The larger setting needs the compressed bytes of person_photo to fit at 99:1.
			// Checking just the current prefix would skip that trial and store the setting raw.
			expect(archive.tables.get("setting")?.deflated).toBe(true);
			if (length === 32) {
				// For the smaller setting the first table alone covers the whole archive.
				const nonempty = [...archive.tables.values()].filter((table) => table.size > 0);
				expect(reads).toHaveLength(nonempty.length + 1);
			}
		} finally {
			archive.zip.close();
		}
	},
);

function command(file: string) {
	const program = new Command();
	backupCommands(program);
	return program.parseAsync(["backup", "--out", file, "--force"], { from: "user" });
}

it.each(["entries", "manifest", "picture", "expanded", "line"])(
	"accepts the exact %s limit and refuses one over before HTTP, stdout or file output",
	async (bound) => {
		const { ctx, dataDir, config } = runtime;
		const client = await signedInApp(runtime);
		const row = {
			key: "text",
			value_json: JSON.stringify("測試".repeat(256)),
			updated_at: ctx.now().toISOString(),
		};
		await ctx.db.insertInto("setting").values(row).execute();
		const file = join(dataDir, "backup.zip");
		await writeInstallationBackup(ctx, createWriteStream(file));
		const archive = await openVerifiedBackup(file);
		archive.zip.close();
		const keys = [...archive.blobs.keys()];
		const missing = { ...archive.manifest, blobs: { count: 0, bytes: 0 }, missingBlobs: keys };
		const manifestBytes = Buffer.byteLength(JSON.stringify(missing));
		const tables = [...archive.tables.values()].reduce((sum, table) => sum + table.size, 0);
		const expanded = tables + archive.manifest.blobs.bytes + manifestBytes;
		// Keep the same real readers, writer and output paths. Scale the entry,
		// manifest and line limits to exercise both sides with a small fixture.
		const limits: { readonly MAX_ENTRIES: number } = format;
		using entries = vi.spyOn(limits, "MAX_ENTRIES", "get");
		using manifest = vi.spyOn(format, "MAX_MANIFEST", "get");
		using line = vi.spyOn(format, "MAX_LINE", "get");
		async function setLimit(over: number) {
			switch (bound) {
				case "line":
					line.mockReturnValue(Buffer.byteLength(JSON.stringify(row)) - over);
					break;
				case "entries":
					entries.mockReturnValue(BACKUP_TABLES.length + 1 + keys.length - over);
					break;
				case "manifest":
					manifest.mockReturnValue(manifestBytes - over);
					break;
				case "picture":
					await ctx.db
						.updateTable("blob")
						.set({ size: format.MAX_BLOB + over })
						.execute();
					break;
				case "expanded":
					config.maxRestoreBytes = (expanded - over) / 4;
					break;
			}
		}
		// Reuse the signed-in installation and capture the CLI's binary stdout.
		using _installation = vi
			.spyOn(common, "withRuntime")
			.mockImplementation((_, work) => work(ctx));
		using out = vi.spyOn(common, "out").mockImplementation(() => {});
		const io: { readonly stdout: NodeJS.WritableStream } = process;
		using stdout = vi.spyOn(io, "stdout", "get");
		const chunks: Buffer[] = [];
		function capture() {
			const stream = new PassThrough();
			stream.on("data", (chunk) => chunks.push(chunk));
			stdout.mockReturnValue(stream);
		}
		await setLimit(0);
		const response = await client.request("/api/backup");
		expect(response.status).toBe(200);
		expect(
			Buffer.from(await response.arrayBuffer())
				.subarray(0, 2)
				.toString(),
		).toBe("PK");
		capture();
		await command("-");
		expect(Buffer.concat(chunks).subarray(0, 2).toString()).toBe("PK");
		await command(file);
		expect(out).toHaveBeenCalledOnce();
		const before = await readFile(file);
		const saved = await openVerifiedBackup(file);
		saved.zip.close();
		expect(saved.manifest.blobs.count).toBe(2);

		// Even a missing file has to be reserved. No preflight reads the store.
		const [key] = keys;
		if (!key) throw new Error("Missing picture");
		await ctx.blobs.delete(key);
		await setLimit(1);
		const error =
			bound === "expanded"
				? {
						code: "bad_request",
						details: { reason: "backup_expanded_size", maxBytes: expanded - 1 },
					}
				: {
						code: "payload_too_large",
						message: {
							line: "Backup row exceeds 64 MiB",
							entries: `Backup exceeds ${BACKUP_TABLES.length + keys.length} ZIP entries`,
							manifest: "Backup manifest exceeds 144 MiB",
							picture: "Backup blob exceeds 256 MiB",
						}[bound],
					};
		using starts = vi.spyOn(ZipFile.prototype, "addReadStream");
		using get = vi.spyOn(ctx.blobs, "get");
		const refused = await client.request("/api/backup");
		expect(refused.status).toBe(bound === "expanded" ? 400 : 413);
		expect(refused.headers.has("Content-Disposition")).toBe(false);
		expect(await refused.json()).toMatchObject({ error });
		chunks.length = 0;
		capture();
		await expect(command("-")).rejects.toMatchObject(error);
		expect(chunks).toHaveLength(0);
		await expect(command(file)).rejects.toMatchObject(error);
		expect((await readFile(file)).equals(before)).toBe(true);
		expect(starts).not.toHaveBeenCalled();
		expect(get).not.toHaveBeenCalled();
	},
);

it("keeps a forced CLI target intact when a picture fails after streaming starts", async () => {
	const { ctx, dataDir } = runtime;
	const file = join(dataDir, "backup.zip");
	await writeInstallationBackup(ctx, createWriteStream(file));
	const before = await readFile(file);
	const { sha256 } = await ctx.db.selectFrom("blob").select("sha256").executeTakeFirstOrThrow();
	await ctx.blobs.delete(sha256);
	await ctx.blobs.put(sha256, Buffer.from("damaged"), "image/jpeg");
	using _installation = vi.spyOn(common, "withRuntime").mockImplementation((_, work) => work(ctx));
	using starts = vi.spyOn(ZipFile.prototype, "addReadStream");
	await expect(command(file)).rejects.toThrow(`Corrupt source blob ${sha256}`);
	expect(starts).toHaveBeenCalled();
	expect((await readFile(file)).equals(before)).toBe(true);
});

it("never subtracts a negative recorded size from another picture's reservation", async () => {
	const { ctx, config } = runtime;
	const { sha256 } = await ctx.db.selectFrom("blob").select("sha256").executeTakeFirstOrThrow();
	config.maxRestoreBytes = 1024 ** 2;
	await ctx.db
		.updateTable("blob")
		.set({ size: 5 * 1024 ** 2 })
		.execute();
	await ctx.db
		.updateTable("blob")
		.set({ size: -5 * 1024 ** 2 })
		.where("sha256", "=", sha256)
		.execute();
	using starts = vi.spyOn(ZipFile.prototype, "addReadStream");
	await expect(writeInstallationBackup(ctx, new PassThrough())).rejects.toMatchObject({
		code: "bad_request",
		details: { reason: "backup_expanded_size", maxBytes: 4 * 1024 ** 2 },
	});
	expect(starts).not.toHaveBeenCalled();
});

import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { expect, it } from "vitest";
import { cliDir } from "../../test/helpers/cli.ts";
import { writeOutput } from "./output.ts";

it("protects a competing writer at the default path and removes the partial export", async () => {
	const dir = await cliDir();
	const file = join(dir, "contacts.csv");
	await expect(
		writeOutput({}, file, async (stream) => {
			await pipeline(Readable.from(["Name\n"]), stream);
			await writeFile(file, "other export");
		}),
	).rejects.toMatchObject({
		code: "conflict",
		message: `${file} already exists. Use --force to replace it.`,
	});
	expect(await readFile(file, "utf8")).toBe("other export");
	expect(await readdir(dir)).toEqual(["contacts.csv"]);
});

it("propagates ENOTDIR from the destination check before starting the export", async () => {
	const dir = await cliDir();
	const file = join(dir, "contacts.csv");
	await writeFile(file, "original");
	await expect(
		writeOutput({ out: join(file, "new") }, file, async () => {
			throw new Error("unexpected write");
		}),
	).rejects.toMatchObject({ code: "ENOTDIR", syscall: "lstat" });
	expect(await readFile(file, "utf8")).toBe("original");
});

it("preserves the link error when cleanup removes the staged file before publication", async () => {
	const dir = await cliDir();
	const file = join(dir, "contacts.csv");
	await expect(
		writeOutput({ out: file }, "-", async (stream) => {
			await pipeline(Readable.from(["Name\n"]), stream);
			const [part] = await readdir(dir);
			expect.assert(part);
			await rm(join(dir, part));
		}),
	).rejects.toMatchObject({ code: "ENOENT", syscall: "link", dest: file });
	expect(await readdir(dir)).toEqual([]);
});

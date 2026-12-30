import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { ZipFile } from "yauzl";
import { walletZip } from "../../../../test/helpers/wallet.ts";
import { inventory } from "../../backup/zip.ts";
import { openWallet } from "./archive.ts";
import { WALLET } from "./limits.ts";

let dir: string;
beforeAll(async () => {
	dir = await mkdtemp(join(tmpdir(), "mn-wallet-test-"));
});
afterAll(async () => rm(dir, { recursive: true, force: true }));
async function open(bytes: Buffer, max = 10, signal?: AbortSignal) {
	const path = join(dir, "input");
	await writeFile(path, bytes);
	return openWallet(path, "名片快手備份-20261229-僅裁切圖-第2卷-共3卷.zip", max, signal);
}
const data: [string, string] = ["data.json", "[]"];
it("recognizes all image extensions under one folder and skips thumbnail, vCard and unrelated bytes", async () => {
	const files: [string, string][] = [
		["圖/", ""],
		["圖/data.json", "[]"],
		["圖/contacts.vcf", "ignored"],
		["圖/images/card-5-thumb.webp", "ignored"],
	];
	const images = ["card-1.jpg", "card-22.jpeg", "card-333-display.png", "card-4444.webp"];
	for (const name of images) files.push([`圖/images/${name}`, "pixels"]);
	for (let i = 0; i < 101; i++) files.push([`圖/other-${i}`, "ignore"]);
	const zip = await walletZip(files, true);
	const archive = await open(zip);
	try {
		expect(archive.json.toString()).toBe("[]");
		expect([...archive.pictures.keys()]).toEqual(images.map((name) => `images/${name}`));
		for (const read of archive.pictures.values()) expect((await read()).toString()).toBe("pixels");
		expect(archive.ignoredCount).toBe(101);
		expect(archive.ignored).toHaveLength(100);
		expect(archive.ignored[0]).toBe("圖/other-0");
	} finally {
		archive.close();
	}
});
it("requires one authority and a common folder and rejects duplicate names", async () => {
	for (const entries of [
		[["other", "x"]],
		[data, data],
		[
			["first/data.json", "[]"],
			["second/note", "x"],
		],
		[["a/b/data.json", "[]"]],
		[data, ["inner/data.json", "[]"]],
	] as [string, string][][])
		await expect(open(await walletZip(entries))).rejects.toMatchObject({ code: "bad_request" });
});
it("refuses unsafe names, links, encryption, unsupported methods and damaged members", async () => {
	const good = await walletZip([data], true);
	const central = good.indexOf("PK\x01\x02");
	const damaged = [good.subarray(0, -3)];
	for (const path of [
		"./xx.json",
		"a//x.json",
		"xx/../bad",
		"/abs.json",
		"x\\xx.json",
		"x\0xx.json",
	]) {
		const zip = await walletZip([data, ["other.txt", "ignored"]]);
		zip.write(path, zip.indexOf("other.txt"));
		zip.write(path, zip.lastIndexOf("other.txt"));
		damaged.push(zip);
	}
	const method = await walletZip([data, ["other", "ignored"]]);
	method[method.lastIndexOf("PK\x03\x04") + 8] = 77;
	method[method.lastIndexOf("PK\x01\x02") + 10] = 77;
	damaged.push(method);
	await expect(
		openWallet(join(dir, "absent"), "file.json", 1, AbortSignal.abort()),
	).rejects.toThrow(/Cancelled/);
	for (const name of [
		"../x.json",
		"/abs.json",
		"x\\xx.json",
		"./xx.json",
		"a//x.json",
		"x\0xx.json",
	]) {
		const copy = Buffer.from(good);
		copy.write(name, 30);
		copy.write(name, central + 46);
		damaged.push(copy);
	}
	for (const [offset, byte] of [
		[30, 65],
		[6, 1],
		[central + 8, 1],
		[central + 10, 77],
		[central + 16, 0],
		[central + 24, 1],
		[central + 24, 3],
		[central + 41, 160],
	] as const) {
		const copy = Buffer.from(good);
		copy[offset] = byte;
		damaged.push(copy);
	}
	for (const bytes of damaged)
		await expect(open(bytes)).rejects.toMatchObject({ code: "bad_request" });
	await expect(open(good, 10, AbortSignal.abort())).rejects.toThrow(/Cancelled/);
});
it("checks picture and manifest declarations before reading", async () => {
	const bytes = await walletZip([data, ["images/card-1.png", "1234"]]);
	(await open(bytes, 4)).close();
	await expect(open(bytes, 3)).rejects.toThrow(/picture/);
	const zip = await walletZip([data, ["filler", randomBytes(700000)]], true);
	const central = zip.readUInt32LE(zip.length - 6);
	zip.writeUInt32LE(64 * 1024 ** 2 + 1, central + 24);
	await expect(open(zip)).rejects.toThrow(/data.json/);
});
it("bounds the retained names across the inventory", async () => {
	const many: [string, string][] = [data];
	for (let i = 0; i < 128; i++) many.push([String(i).padEnd(65535, "x"), ""]);
	const name = "z".repeat(128 - data[0].length);
	(await open(await walletZip([...many, [name, ""]]))).close();
	await expect(open(await walletZip([...many, [`${name}z`, ""]]))).rejects.toThrow(/ZIP names/);
});
it("enforces the inventory count, aggregate size, ratio and compressed sum at their edges", async () => {
	function check(
		count: number,
		expanded: number,
		compressed: number,
		size = compressed,
		declared = count,
	) {
		const zip = {
			entryCount: declared,
			fileSize: size,
			async *eachEntry() {
				for (let i = 0; i < count; i++) {
					const fileName = String(i);
					yield {
						fileName,
						fileNameRaw: Buffer.from(fileName),
						isEncrypted: () => false,
						compressionMethod: 8,
						uncompressedSize: i ? 0 : expanded,
						compressedSize: i ? 0 : compressed,
					};
				}
			},
		} as unknown as ZipFile;
		return inventory(zip, WALLET.entries, WALLET.expanded, undefined, async () => {});
	}
	expect((await check(20010, 1024 ** 3, 11000000)).names.size).toBe(20010);
	await expect(check(1, 0, 0, 0, 20011)).rejects.toThrow(/Too many/);
	await expect(check(20011, 0, 0, 0, 20010)).rejects.toThrow(/unsupported/);
	await expect(check(1, 1024 ** 3 + 1, 11000000)).rejects.toThrow(/uncompressed/);
	await expect(check(1, 100, 1)).resolves.toMatchObject({ expandedBytes: 100 });
	await expect(check(1, 101, 1)).rejects.toThrow(/ratio/);
	await expect(check(1, 100, 2, 1)).rejects.toThrow(/compressed/);
});

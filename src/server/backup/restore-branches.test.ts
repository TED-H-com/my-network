import { createWriteStream } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { beforeEach, expect, it } from "vitest";
import { ZipFile } from "yazl";
import { insertPhoto } from "../../../test/helpers/faces.ts";
import { contact, person } from "../../../test/helpers/people.ts";
import {
	createTestRuntime,
	TEST_DIALECT,
	type TestRuntime,
} from "../../../test/helpers/runtime.ts";
import { schemaVersion } from "../db/connect.ts";
import { savePerson } from "../domain/people.ts";
import { openVerifiedBackup, restoreBackup, verifyBackup, writeBackup } from "./index.ts";

const options = {
	createdAt: new Date("2026-12-27T00:00:00Z"),
	appVersion: "0.1.0",
	schemaVersion: schemaVersion(TEST_DIALECT),
};
let source: TestRuntime;
let path: string;
beforeEach(async () => {
	source = await createTestRuntime();
	path = join(source.dataDir, "archive.zip");
	return () => source.dispose();
});
const save = () => writeBackup(source.ctx, createWriteStream(path), options);

it.for(["foreign format", "duplicate missing key", "compressed size"] as const)(
	"rejects a ZIP with a %s during inspection",
	async (kind) => {
		const manifest = await save();
		const zip = new ZipFile();
		const writing = pipeline(zip.outputStream, createWriteStream(path));
		const key = "a".repeat(64);
		const metadata =
			kind === "foreign format"
				? { ...manifest, format: "contacts" }
				: { ...manifest, missingBlobs: [key, key] };
		zip.addBuffer(Buffer.from(JSON.stringify(metadata)), "manifest.json");
		zip.end();
		await writing;
		if (kind === "compressed size") {
			const bytes = await readFile(path);
			// Central directory compressed size exceeds the entire file, before any inflation.
			const central = bytes.readUInt32LE(bytes.length - 6);
			expect(bytes.readUInt32LE(central)).toBe(0x02014b50);
			bytes.writeUInt32LE(bytes.length + 1, central + 20);
			await writeFile(path, bytes);
		}
		const messages = {
			"foreign format": "Invalid backup manifest",
			"duplicate missing key": "Duplicate missing blob key",
			"compressed size": "Invalid compressed backup size",
		};
		await expect(verifyBackup(path)).rejects.toMatchObject({
			code: "bad_request",
			message: messages[kind],
		});
	},
);

it.for(["mime", "table"])(
	"refuses a reused archive missing a %s entry and leaves the target untouched",
	async (kind, { onTestFinished }) => {
		await insertPhoto(source.ctx);
		await save();
		const target = await createTestRuntime();
		onTestFinished(() => target.dispose());
		const archive = await openVerifiedBackup(path);
		try {
			if (kind === "mime") archive.mime.clear();
			else archive.tables.delete("person_photo");
			await expect(restoreBackup(target.ctx, archive, options)).rejects.toMatchObject({
				code: "bad_request",
				message: kind === "mime" ? "Missing backup picture type" : "Missing table person_photo",
			});
			expect(await target.ctx.db.selectFrom("blob").selectAll().execute()).toEqual([]);
			expect(await target.ctx.db.selectFrom("person_photo").selectAll().execute()).toEqual([]);
			for await (const key of target.ctx.blobs.list()) expect.fail(`Unexpected upload ${key}`);
		} finally {
			archive.zip.close();
		}
	},
);

it("identifies unnamed conflicting profiles by id while preserving the restored records", async ({
	onTestFinished,
}) => {
	const { ctx } = source;
	const target = await createTestRuntime();
	onTestFinished(() => target.dispose());
	const ids: string[] = [];
	for (const note of ["Met in Taipei", "Met in Hsinchu"]) {
		const edit = person(
			{},
			{ note, contacts: [contact("email", `office${ids.length}@example.com`)] },
		);
		const saved = await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
		ids.push(saved.id);
	}
	// A legacy undo could leave two profiles marked.
	await ctx.db.updateTable("person").set({ is_self: 1 }).execute();
	await save();
	const report = await restoreBackup(target.ctx, path, options);
	expect(report.clearedProfiles).toEqual([...ids].sort());
	expect(
		await target.ctx.db
			.selectFrom("person")
			.select(["id", "note", "is_self"])
			.orderBy("note")
			.execute(),
	).toEqual([
		{ id: ids[1], note: "Met in Hsinchu", is_self: 0 },
		{ id: ids[0], note: "Met in Taipei", is_self: 0 },
	]);
});

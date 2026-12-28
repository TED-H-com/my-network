import { join } from "node:path";
import { expect, it } from "vitest";
import { cliDir, localCliRuntime, runCli } from "../../../test/helpers/cli.ts";
import { insertPhoto } from "../../../test/helpers/faces.ts";
import { googleCredentials } from "../../../test/helpers/google.ts";
import { person } from "../../../test/helpers/people.ts";
import { MOCK_API_KEY } from "../../../tools/mock-upstream/server.ts";
import { savePerson } from "../../server/domain/people.ts";
import { readSetting, saveAiSettings, writeSetting } from "../../server/domain/settings.ts";
import { encryptSecret } from "../../server/secrets.ts";
import { backupCommands } from "./backup.ts";

it("distinguishes excluded pictures from missing bytes and warns about cleared profiles and keys", async () => {
	const ctx = await localCliRuntime();
	const { dataDir } = ctx.config;
	const file = join(dataDir, "backup.zip");
	for (const latin of ["David Wang", "Ada Lin"])
		await savePerson(ctx, null, { edit: person({ latin }), baseUpdatedAt: null }, "owner");
	// A pre-fix merge undo could leave two contacts marked as the owner's profile.
	const people = await ctx.db
		.updateTable("person")
		.set({ is_self: 1 })
		.returning(["id", "name_latin"])
		.execute();
	people.sort((a, b) => (a.id < b.id ? -1 : 1));
	const first = people[0];
	expect.assert(first);
	await insertPhoto(ctx, { personId: first.id });
	const { original_sha } = await ctx.db
		.selectFrom("person_photo")
		.select("original_sha")
		.executeTakeFirstOrThrow();
	await ctx.blobs.delete(original_sha);
	await saveAiSettings(ctx, {
		provider: "openai-compatible",
		model: "mock-gpt-small",
		apiKey: MOCK_API_KEY,
		baseUrl: "http://127.0.0.1",
	});
	await writeSetting(ctx.db, ctx.now().toISOString(), "googleAuth", {
		...(await readSetting(ctx.db, "googleAuth")),
		clientEncrypted: encryptSecret(ctx.masterKey, JSON.stringify(googleCredentials)),
	});
	const excluded =
		"This archive contains image references only. The images were excluded from the backup.";
	const backup = await runCli(backupCommands, dataDir, ["backup", "--out", file]);
	expect(backup.stderr).toEqual(["mynetwork: Backup is missing 1 image files."]);
	const target = await cliDir();
	const { stdout, stderr } = await runCli(backupCommands, target, ["restore", file, "--yes"]);
	expect(stdout).toContain("Image files: 0 (0 bytes), missing: 1");
	expect(stdout).not.toContain(excluded);
	expect(stdout.at(-1)).toBe("Restored 2 people. Image files written: 0, skipped: 0, missing: 1.");
	expect(stderr).toEqual([
		`mynetwork: Multiple profiles were marked as yours. All marks were cleared. Edit your contact to mark it again. 多位聯絡人設為本人，已全部取消標記。請編輯自己的聯絡人，重新設為本人。 ${people.map((p) => p.name_latin).join(", ")}`,
		"mynetwork: Reconnect Google Contacts in Settings. 請在設定中重新連結 Google 聯絡人。",
		"mynetwork: The saved AI key could not be read. Enter it again in Settings.",
	]);
	const { db } = await localCliRuntime(target);
	expect(await readSetting(db, "googleAuth")).toMatchObject({
		clientEncrypted: null,
		reconnect: true,
	});
	expect(await readSetting(db, "ai")).toMatchObject({ apiKeyEncrypted: null });
	expect(await db.selectFrom("person").select("is_self").execute()).toEqual([
		{ is_self: 0 },
		{ is_self: 0 },
	]);
	await runCli(backupCommands, dataDir, ["backup", "--no-photos", "--out", file, "--force"]);
	const omitted = await runCli(backupCommands, await cliDir(), ["restore", file, "--yes"]);
	expect(omitted.stdout).toContain(excluded);
	expect(omitted.stdout).toContain("Image files: 0 (0 bytes), missing: 0");
});

it("does not label an empty address book as an archive with excluded images", async () => {
	const source = await cliDir();
	const file = join(source, "empty.zip");
	await runCli(backupCommands, source, ["backup", "--out", file]);
	const { stdout, stderr } = await runCli(backupCommands, await cliDir(), [
		"restore",
		file,
		"--yes",
	]);
	expect(stdout).not.toContain(
		"This archive contains image references only. The images were excluded from the backup.",
	);
	expect(stdout).toContain("Restored 0 people. Image files written: 0, skipped: 0, missing: 0.");
	expect(stderr).toEqual([]);
});

import { createWriteStream } from "node:fs";
import { join } from "node:path";
import { sql } from "kysely";
import { afterEach, beforeEach, expect, it } from "vitest";
import { person } from "../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { newId } from "../../shared/ids.ts";
import { encryptSecret } from "../secrets.ts";
import { getAiUsage } from "./ai-usage.ts";
import { restoreInstallationBackup, writeInstallationBackup } from "./backup.ts";
import { getPerson, savePerson } from "./people.ts";
import { readSetting, writeSetting } from "./settings.ts";
import { createTag, listTags } from "./tags.ts";

let source: TestRuntime;
let target: TestRuntime;
const at = "2026-12-26T08:00:00.000Z";
beforeEach(async () => {
	source = await createTestRuntime({}, { now: () => new Date(at) });
	target = await createTestRuntime({}, { now: () => new Date(at) });
});
afterEach(async () => {
	await Promise.all([source.dispose(), target.dispose()]);
});

async function restore() {
	const path = join(source.dataDir, "backup.zip");
	await writeInstallationBackup(source.ctx, createWriteStream(path));
	return restoreInstallationBackup(target.ctx, path);
}

it.each(["local", "restored"])(
	"keeps the readable %s Google client while clearing unreadable authorization and requiring reconnect",
	async (keep) => {
		const local = encryptSecret(target.ctx.masterKey, "local-client");
		const incoming = encryptSecret(
			keep === "local" ? source.ctx.masterKey : target.ctx.masterKey,
			"restored-client",
		);
		const auth = {
			clientEncrypted: incoming,
			refreshEncrypted: encryptSecret(source.ctx.masterKey, "incoming-grant"),
			email: "david@example.test",
			reconnect: false,
		};
		await writeSetting(source.ctx.db, at, "googleAuth", auth);
		await writeSetting(target.ctx.db, at, "googleAuth", {
			...auth,
			clientEncrypted: local,
			refreshEncrypted: encryptSecret(target.ctx.masterKey, "local-grant"),
			email: "mei@example.test",
		});
		expect((await restore()).googleCredentialsCleared).toBe(true);
		expect(await readSetting(target.ctx.db, "googleAuth")).toEqual({
			clientEncrypted: keep === "local" ? local : incoming,
			refreshEncrypted: null,
			email: null,
			reconnect: true,
		});
	},
);

it("reports every ambiguous profile by name and keeps the contacts without choosing an owner", async () => {
	const names = ["王大明", "林美晴"];
	const ids = [];
	for (const local of names) {
		const edit = person({ local });
		ids.push((await savePerson(source.ctx, null, { edit, baseUpdatedAt: null }, "owner")).id);
	}
	// Older undo could leave both records marked as the owner's profile.
	await source.ctx.db.updateTable("person").set({ is_self: 1 }).execute();
	expect((await restore()).clearedProfiles).toEqual(names);
	for (const id of ids) expect((await getPerson(target.ctx.db, id)).isSelf).toBe(false);
});

// Restore checks the table columns, but category, purpose and month are free text on disk.
it("sorts unrecognized restored tag categories with the first category and breaks ties by name", async () => {
	const { ctx } = source;
	for (const name of ["Bravo", "Delta", "Alpha", "Charlie"])
		await createTag(ctx, { name, category: name === "Delta" ? "custom" : "industry" }, "owner");
	await ctx.db
		.updateTable("tag")
		.set({ category: sql`'unknown'` })
		.where("name", "!=", "Delta")
		.execute();
	await restore();
	await createTag(target.ctx, { name: "Baker", category: "industry" }, "owner");
	expect((await listTags(target.ctx.db)).map((t) => t.name)).toEqual([
		"Alpha",
		"Baker",
		"Bravo",
		"Charlie",
		"Delta",
	]);
});

it("counts restored calls of unknown purpose without assigning them to a purpose or counting malformed months", async () => {
	const { db } = source.ctx;
	const row = {
		id: newId(),
		at,
		month: "2026-12",
		purpose: "tags",
		provider: "openai",
		model: "local",
		input_tokens: 10,
		output_tokens: 2,
		outcome: "ok",
		error_code: "",
	} as const;
	await db
		.insertInto("ai_usage")
		.values([row, { ...row, id: newId(), month: "2026-11-01" }])
		.execute();
	await db
		.updateTable("ai_usage")
		.set({ purpose: sql`'unknown'` })
		.where("id", "=", row.id)
		.execute();
	await restore();
	const usage = await getAiUsage(target.ctx, "2026-12");
	const totals = { calls: 1, requests: 1, inputTokens: 10, outputTokens: 2 };
	expect(usage.totals).toMatchObject(totals);
	expect(usage.byModel).toEqual([{ ...totals, provider: "openai", model: "local" }]);
	expect(usage.byPurpose.every((item) => item.requests === 0)).toBe(true);
	expect(usage.months.filter((item) => item.requests)).toEqual([{ ...totals, month: "2026-12" }]);
});

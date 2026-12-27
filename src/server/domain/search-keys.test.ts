import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { person } from "../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { createRuntime } from "../bootstrap.ts";
import { migrateTo, schemaVersion } from "../db/connect.ts";
import * as fold from "../db/search-fold.ts";
import { savePerson } from "./people.ts";
import { searchKeysCurrent } from "./search-keys.ts";

let runtime: TestRuntime;

beforeEach(async () => {
	runtime = await createTestRuntime();
	const { ctx } = runtime;
	await savePerson(ctx, null, { edit: person({ local: "張偉" }), baseUpdatedAt: null }, "owner");
	await ctx.db.updateTable("person").set({ name_key_local: "張偉", search_text: "張偉" }).execute();
	await ctx.db.deleteFrom("setting").where("key", "=", "searchKeyVersion").execute();
});

afterEach(async () => {
	await runtime.dispose();
});

async function checkKeys() {
	const { db } = runtime.ctx;
	expect(await db.selectFrom("person").selectAll().execute()).toMatchObject([
		{ name_local: "張偉", name_key_local: "张伟", search_text: "张伟" },
	]);
	expect(await searchKeysCurrent(db)).toBe(true);
}

it("rebuilds unversioned keys once and skips writes on the next startup", async () => {
	using rebuild = vi.spyOn(fold, "rebuildSearchKeys");
	runtime = await runtime.reopen();
	await checkKeys();
	const settings = () => runtime.ctx.db.selectFrom("setting").selectAll().execute();
	const before = await settings();
	expect(before).toMatchObject([
		{ key: "searchKeyVersion", value_json: String(fold.SEARCH_KEY_VERSION) },
	]);
	runtime = await runtime.reopen();
	await checkKeys();
	expect(await settings()).toEqual(before);
	expect(rebuild).toHaveBeenCalledOnce();
});

it.each([
	"0001_initial",
	"0002_ai_usage",
	"0003_google_sync",
	"0004_card_read_request",
	"0005_capture_keys",
	"0006_person_client_key",
	"0007_card_reading_settled",
])("serializes two startups on %s and logs one rebuild", async (schema) => {
	expect(schemaVersion(runtime.ctx.dialect)).toBe("0008_owner_decisions");
	await migrateTo(runtime.database, schema);
	await runtime.ctx.db
		.insertInto("setting")
		.values({
			key: "searchKeyVersion",
			value_json: "0",
			updated_at: runtime.ctx.now().toISOString(),
		})
		.execute();
	const info = vi.fn();
	const start = () =>
		createRuntime(runtime.config, { ...runtime.storage, log: { ...runtime.ctx.log, info } });
	const started = await Promise.all([start(), start()]);
	try {
		await checkKeys();
		expect(info).toHaveBeenCalledExactlyOnceWith("Rebuilt search keys", {
			version: fold.SEARCH_KEY_VERSION,
			count: 1,
			elapsedMs: expect.any(Number),
		});
	} finally {
		await Promise.all(started.map((other) => other.close()));
	}
});

it("rolls back a failed startup rebuild and retries at the next start", async () => {
	const original = fold.rebuildSearchKeys;
	using rebuild = vi
		.spyOn(fold, "rebuildSearchKeys")
		.mockImplementationOnce(async (tx, readers) => {
			await original(tx, readers);
			throw new Error("rebuild failed");
		});
	await expect(createRuntime(runtime.config, runtime.storage)).rejects.toMatchObject({
		code: "internal",
		message: "Could not refresh search keys",
	});
	expect(rebuild).toHaveBeenCalledOnce();
	expect(await searchKeysCurrent(runtime.ctx.db)).toBe(false);
	expect(await runtime.ctx.db.selectFrom("person").select("search_text").execute()).toEqual([
		{ search_text: "張偉" },
	]);
	runtime = await runtime.reopen();
	await checkKeys();
});

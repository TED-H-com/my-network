import { expect, it } from "vitest";
import { contact, person } from "../../../test/helpers/people.ts";
import { createTestRuntime } from "../../../test/helpers/runtime.ts";
import { savePerson } from "../domain/people.ts";
import { refreshSearchKeys } from "../domain/search-keys.ts";
import { migrateTo } from "./connect.ts";
import { transientWriteError } from "./errors.ts";
import { buildMigrations } from "./migrations.ts";
import { containsPattern, likeEscaped } from "./util.ts";

it("retries connection SQLSTATEs and uncoded pg Errors but not other failures", () => {
	expect(transientWriteError(null, "postgres")).toBe(false);
	expect(transientWriteError("disconnected", "postgres")).toBe(false);
	expect(transientWriteError({ code: "08006" }, "postgres")).toBe(true);
	expect(transientWriteError({ code: "08P01" }, "postgres")).toBe(true);
	expect(transientWriteError({ code: "080060" }, "postgres")).toBe(false);
	expect(transientWriteError(Object.assign(new Error(), { code: "23505" }), "postgres")).toBe(
		false,
	);
	expect(transientWriteError(new Error("Connection terminated"), "postgres")).toBe(true);
	expect(transientWriteError(new Error("Connection terminated"), "sqlite")).toBe(false);
	expect(transientWriteError({ name: "Error" }, "postgres")).toBe(false);
	expect(transientWriteError(new TypeError(), "postgres")).toBe(false);
});

it("escapes percent, underscore and backslash as literal characters in LIKE searches", async ({
	onTestFinished,
}) => {
	const runtime = await createTestRuntime();
	onTestFinished(() => runtime.dispose());
	const { db } = runtime.ctx;
	const keys = ["a%_\\b", "axy\\b", "a%z\\b", "a%_b"];
	await db
		.insertInto("setting")
		.values(keys.map((key) => ({ key, value_json: "true", updated_at: "2026-12-27T00:00:00Z" })))
		.execute();
	const rows = await db
		.selectFrom("setting")
		.select("key")
		.where(likeEscaped("key", containsPattern("%_\\")))
		.execute();
	expect(rows).toEqual([{ key: keys[0] }]);
});

it("skips email-only contact batches and still rebuilds the person search text", async ({
	onTestFinished,
}) => {
	const runtime = await createTestRuntime();
	onTestFinished(() => runtime.dispose());
	const { ctx } = runtime;
	const edit = person(
		{ latin: "David Wang" },
		{ contacts: [contact("email", "David.Wang@example.com")] },
	);
	await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
	const before = await ctx.db.selectFrom("contact_point").selectAll().execute();
	await ctx.db.updateTable("person").set({ search_text: "" }).execute();
	expect(await refreshSearchKeys(ctx.db, ctx.now)).toBe(1);
	expect(await ctx.db.selectFrom("contact_point").selectAll().execute()).toEqual(before);
	expect(
		(await ctx.db.selectFrom("person").select("search_text").executeTakeFirstOrThrow()).search_text,
	).toContain("david");
});

it("rolls back every initial table without touching the live installation", async ({
	onTestFinished,
}) => {
	const runtime = await createTestRuntime();
	onTestFinished(() => runtime.dispose());
	await runtime.ctx.withStaging(async (stage) => {
		await migrateTo(stage, "0001_initial");
		const tables = () => stage.db.introspection.getTables();
		expect((await tables()).map((t) => t.name)).toContain("auth_secret");
		const down = buildMigrations(stage.dialect)["0001_initial"]?.down;
		if (!down) throw new Error("Missing initial rollback");
		await down(stage.db);
		expect(await tables()).toEqual([]);
	});
	expect((await runtime.ctx.db.introspection.getTables()).map((t) => t.name)).toContain("person");
});

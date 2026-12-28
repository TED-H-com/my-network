import { expect, it } from "vitest";
import { googleFixture } from "../../../test/helpers/google.ts";
import { person } from "../../../test/helpers/people.ts";
import { googleWorker, queueReceive, queueSend } from "../google/jobs.ts";
import { mergePeople } from "./merge.ts";
import { savePerson } from "./people.ts";

const fixture = googleFixture();

it("rejects a mismatched source id without dismissing its pending Google change", async () => {
	const { ctx, connect, control } = fixture();
	const { db } = ctx;
	await connect();
	const add = (latin: string) =>
		savePerson(ctx, null, { edit: person({ latin }), baseUpdatedAt: null }, "owner");
	const source = await add("David Wang");
	await queueSend(ctx);
	await googleWorker(ctx).idle();
	const link = await db.selectFrom("google_link").selectAll().executeTakeFirstOrThrow();
	expect(link.person_id).toBe(source.id);
	control.google.edit(link.resource_name, { biographies: [{ value: "Spring meeting" }] });
	await queueReceive(ctx);
	await googleWorker(ctx).idle();
	const keeper = await add("D. Wang");
	const snapshot = async () => ({
		people: await db.selectFrom("person").selectAll().orderBy("id").execute(),
		links: await db.selectFrom("google_link").selectAll().execute(),
		questions: await db.selectFrom("review_item").selectAll().execute(),
		changes: await db.selectFrom("change_log").selectAll().orderBy("id").execute(),
	});
	const before = await snapshot();
	expect(before.questions).toMatchObject([
		{ person_id: source.id, kind: "google_update", status: "open" },
	]);
	// NUL is removed from SQL text parameters, but survives in JSON history.
	const mergedId = `${source.id}\u0000`;
	await expect(mergePeople(ctx, keeper.id, mergedId, "owner")).rejects.toMatchObject({
		code: "not_found",
		details: { reason: "person_missing" },
	});
	expect(await snapshot()).toEqual(before);
});

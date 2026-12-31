import { DeleteQueryNode, TableNode } from "kysely";
import { expect, it } from "vitest";
import { googleLeaseFixture } from "../../../test/helpers/google-lease.ts";
import { person } from "../../../test/helpers/people.ts";
import { Hold } from "../../../test/helpers/staging.ts";
import { readSetting } from "../domain/settings.ts";
import { getJob } from "../jobs/queue.ts";
import { googleStatus, googleWorker, queueReceive, queueSend } from "./jobs.ts";
import { exclusiveGoogle, runSend, startOverGoogle } from "./sync.ts";

const { fixture, add, send, link, questions, takeOver, duringHold } = googleLeaseFixture();

it("shows the nickname of a stopped contact with neither spelling of a name", async () => {
	const { ctx } = fixture();
	const personId = await add(person({}, { nickname: "小明" }));
	await send();
	const row = await link(personId);
	await ctx.db
		.updateTable("google_link")
		.set({ deleted_in_google: 1 })
		.where("person_id", "=", personId)
		.execute();
	expect((await googleStatus(ctx, true)).stoppedContacts).toEqual([
		{
			name: "小明",
			personId,
			resourceName: row.resource_name,
			lastSyncedAt: row.last_synced_at,
			googleSyncCleared: false,
		},
	]);
});

it.each(["interrupted receive", "refused receive", "interrupted send"])(
	"cancels an old %s when Start over wins after lease release",
	async (scenario) => {
		const { ctx, control, client, connect } = fixture();
		const sending = scenario === "interrupted send";
		const refused = scenario === "refused receive";
		await add();
		await send();
		const linkEmail = control.google.email;
		if (sending) await ctx.db.updateTable("person").set({ note: "台北" }).execute();
		const { id } = await (sending ? queueSend(ctx) : queueReceive(ctx));
		if (sending)
			await ctx.db.updateTable("job").set({ max_attempts: 1 }).where("id", "=", id).execute();
		// Stop just after exclusiveGoogle releases the lease, before the worker records the error.
		const release = new Hold((node) => {
			if (!DeleteQueryNode.is(node)) return false;
			const table = node.from.froms[0];
			return (
				!!table &&
				TableNode.is(table) &&
				table.table.identifier.name === "auth_secret" &&
				JSON.stringify(node.where).includes('"google_busy"')
			);
		});
		if (refused) control.enqueue({}, { status: 403 });
		else control.enqueue({}, { hold: "request" });
		const working = googleWorker({ ...ctx, db: ctx.db.withPlugin(release) }).idle();
		try {
			if (!refused)
				await duringHold(sending ? "/v1/contactGroups" : "/v1/people/me/connections", takeOver);
			await release.reached;
			expect((await client.request("/api/google/disconnect", { method: "POST" })).ok).toBe(true);
			control.google.email = "second@example.com";
			await connect();
			await exclusiveGoogle(ctx, () =>
				startOverGoogle(ctx, { email: control.google.email, linkEmail }),
			);
		} finally {
			release.release();
			await working;
		}
		expect(await readSetting(ctx.db, "googleRun")).toEqual({
			generation: 1,
			linkEmail: null,
			pending: 0,
			last: null,
		});
		expect(await getJob(ctx.db, id)).toMatchObject({
			status: "done",
			attempts: 1,
			lastError: "",
			result: { jobId: id, cancelled: true, error: null, failed: 0, httpStatus: null },
		});
		expect(await ctx.db.selectFrom("google_link").selectAll().execute()).toEqual([]);
		expect(await questions()).toEqual([]);
	},
);

it("reads the prior agreement and confirms a standalone send without an ambient lease", async () => {
	const { ctx, control } = fixture();
	const personId = await add();
	await send();
	const original = await link(personId);
	await ctx.db.updateTable("person").set({ nickname: "小明" }).where("id", "=", personId).execute();
	const { id } = await queueSend(ctx);
	const result = await runSend(ctx, {
		id,
		kind: "google_send",
		attempt: 1,
		maxAttempts: 4,
		signal: new AbortController().signal,
	});
	expect(result).toMatchObject({ updated: 1, conflicts: 0, failed: 0, error: null });
	expect((await googleStatus(ctx)).last).toEqual(result);
	const saved = await link(personId);
	expect(saved.etag).not.toBe(original.etag);
	expect(saved.resource_name).toBe(original.resource_name);
	expect(JSON.parse(saved.baseline_json).nicknames).toMatchObject({
		mine: [{ value: "小明" }],
		google: [{ value: "小明" }],
	});
	expect(control.google.contacts.get(saved.resource_name)).toMatchObject({
		nicknames: [{ value: "小明" }],
	});
});

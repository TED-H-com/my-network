import { beforeEach, expect, it } from "vitest";
import { googleFixture } from "../../../test/helpers/google.ts";
import { person } from "../../../test/helpers/people.ts";
import { savePerson } from "../domain/people.ts";
import { googleStatus, googleWorker, queueSend } from "./jobs.ts";

const fixture = googleFixture();
const failedPrecondition = {
	status: 400,
	value: { error: { errors: [{ reason: "failedPrecondition" }] } },
};

async function send() {
	const { ctx } = fixture();
	const job = await queueSend(ctx);
	await googleWorker(ctx).idle();
	const { last } = await googleStatus(ctx);
	expect(last?.jobId).toBe(job.id);
	return last;
}

beforeEach(async () => {
	const { ctx, connect } = fixture();
	await connect();
	for (const latin of ["Taylor", "Alex", "Morgan"]) {
		await savePerson(ctx, null, { edit: person({ latin }), baseUpdatedAt: null }, "owner");
	}
	expect(await send()).toMatchObject({ created: 3 });
	await ctx.db.updateTable("person").set({ note: "Local edit" }).execute();
});

function updateStatuses() {
	return fixture()
		.control.requests.filter((request) => request.path === "/v1/people:batchUpdateContacts")
		.map((request) => request.responseStatus);
}

async function expectUpdated(status: number) {
	const { ctx, control } = fixture();
	expect(await send()).toMatchObject({ updated: 3, failed: 0, conflicts: 0, error: null });
	expect(updateStatuses()).toEqual([status, 200]);
	const links = await ctx.db.selectFrom("google_link").selectAll().execute();
	expect(links).toHaveLength(3);
	for (const link of links) {
		expect(link.last_error).toBe("");
		expect(control.google.contacts.get(link.resource_name)).toMatchObject({
			etag: link.etag,
			biographies: [{ value: "Local edit" }],
		});
	}
}

it.each([failedPrecondition, { status: 409 }, { status: 412 }])(
	"retries all three unchanged etags after Google refuses the batch with HTTP $status",
	async (refusal) => {
		// Token refresh, label lookup, contact read, then the refused update.
		fixture().control.enqueue({}, {}, {}, refusal);
		await expectUpdated(refusal.status);
	},
);

it("asks about a concurrent Google phone edit and retries the other contacts after a refusal", async () => {
	const { control, ctx } = fixture();
	const { google } = control;
	const { resource_name } = await ctx.db
		.selectFrom("google_link")
		.select("resource_name")
		.executeTakeFirstOrThrow();
	// Only the preflight read sees the snapshot from before the phone edit.
	const responses = Array.from(google.contacts, ([requestedResourceName, person]) => ({
		requestedResourceName,
		person,
	}));
	const phoneNumbers = [{ value: "555-0123" }];
	google.edit(resource_name, { phoneNumbers });
	control.enqueue({}, {}, { value: { responses } }, failedPrecondition);
	expect(await send()).toMatchObject({ updated: 2, conflicts: 1, failed: 0, unchanged: 0 });
	expect(updateStatuses()).toEqual([400, 200]);
	expect(google.contacts.get(resource_name)?.biographies).toEqual([]);
	expect(google.contacts.get(resource_name)?.phoneNumbers).toEqual(phoneNumbers);
	expect((await googleStatus(ctx)).conflicts).toBe(1);
});

it("marks all three contacts failed after two refused updates", async () => {
	const { ctx, control } = fixture();
	control.enqueue({}, {}, {}, failedPrecondition, {}, failedPrecondition);
	expect(await send()).toMatchObject({
		updated: 0,
		failed: 3,
		conflicts: 0,
		error: "upstream_failed",
	});
	expect(updateStatuses()).toEqual([400, 400]);
	const links = await ctx.db.selectFrom("google_link").select("last_error").execute();
	expect(links).toHaveLength(3);
	for (const link of links) expect(link.last_error).toBe("upstream_failed");
});

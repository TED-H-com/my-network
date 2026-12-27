import { expect, it } from "vitest";
import { googleLeaseFixture } from "../../../test/helpers/google-lease.ts";
import { person } from "../../../test/helpers/people.ts";
import { googleBusyMessage } from "../../shared/google.ts";
import { mergePeople, pendingDeleteKey } from "../domain/merge.ts";
import { reviewPayload } from "../domain/review.ts";
import { readSetting } from "../domain/settings.ts";
import { getJob } from "../jobs/queue.ts";
import { googleImportJob } from "./import.ts";
import { googleWorker, queueGoogleImport, queueReceive } from "./jobs.ts";
import { answerGoogle, exclusiveGoogle, startOverGoogle } from "./sync.ts";

const { fixture, add, finish, send, receive, link, questions, conflict, takeOver, duringHold } =
	googleLeaseFixture();
const busy = { code: "busy", details: { reason: "google_busy" } };
const lookup = "/v1/people:batchGet";
const groups = "/v1/contactGroups";
const run = () => readSetting(fixture().ctx.db, "googleRun");
const links = () =>
	fixture().ctx.db.selectFrom("google_link").selectAll().orderBy("person_id").execute();

it("refuses a late receive even when the new lease holder left the token unchanged", async () => {
	const { ctx, control } = fixture();
	const id = await add();
	await send();
	expect(await receive()).toMatchObject({ changed: 0 });
	const before = await run();
	expect(before.syncToken).toBeTruthy();
	control.google.edit((await link(id)).resource_name, { nicknames: [{ value: "Dave" }] });
	const job = await queueReceive(ctx);
	control.enqueue({}, {}, { hold: "request" });
	const receiving = googleWorker(ctx).idle();
	await duringHold(groups, takeOver);
	await receiving;
	expect(await run()).toEqual(before);
	expect(await questions()).toEqual([]);
	expect(await getJob(ctx.db, job.id)).toMatchObject({
		status: "queued",
		lastError: googleBusyMessage,
	});
});

it("keeps the conflict open when a stale answer finds the contact missing", async () => {
	const { ctx, control } = fixture();
	const id = await add();
	await send();
	const name = (await link(id)).resource_name;
	await ctx.db.updateTable("person").set({ note: "台北" }).execute();
	control.google.edit(name, { biographies: [{ value: "台中" }] });
	expect(await send()).toMatchObject({ conflicts: 1 });
	const { row, answer } = await conflict();
	const before = await link(id);
	control.google.deleteContact(name);
	control.enqueue({}, { hold: "request" });
	const answering = expect(
		answerGoogle(ctx, row, { ...answer, decision: "send_mine" }),
	).rejects.toMatchObject(busy);
	await duringHold(lookup, takeOver);
	await answering;
	expect(await questions()).toEqual([row]);
	expect(await link(id)).toEqual(before);
});

const previewRows = () => fixture().ctx.db.selectFrom("google_import").selectAll().execute();
async function preview() {
	const { ctx, control } = fixture();
	control.google.edit("people/david", { names: [{ givenName: "David", familyName: "Wang" }] });
	const { id } = await queueGoogleImport(ctx, null);
	await finish({ id });
	const rows = await previewRows();
	expect(rows).toMatchObject([{ job_id: id, saved_json: null }]);
	expect((await run()).unlinkedRead?.unlinked).toBe(1);
	return { previewId: id, rows };
}

async function interruptImport(id: string, path: string) {
	const { ctx, control } = fixture();
	await ctx.db.updateTable("job").set({ max_attempts: 1 }).where("id", "=", id).execute();
	control.enqueue({}, {}, { hold: "request" });
	const importing = googleWorker(ctx).idle();
	await duringHold(path, async () => {
		await takeOver();
		const job = await ctx.db
			.selectFrom("job")
			.select(["attempts", "status", "locked_until"])
			.where("id", "=", id)
			.executeTakeFirstOrThrow();
		expect(job).toMatchObject({ attempts: 1, status: "running" });
		expect(Date.parse(job.locked_until ?? "")).toBeGreaterThan(ctx.now().getTime());
	});
	await importing;
}

async function expectBusyImport(id: string) {
	const { ctx } = fixture();
	expect(await googleImportJob(ctx.db, id)).toMatchObject({
		status: "failed",
		error: "busy",
		reason: "google_busy",
	});
	expect((await getJob(ctx.db, id)).result).toBeNull();
}

it("preserves the preview and unlinked count after a takeover during preview", async () => {
	const { ctx, control } = fixture();
	const { rows } = await preview();
	const before = await run();
	control.google.edit("people/alex", { names: [{ givenName: "Alex", familyName: "Chen" }] });
	const { id } = await queueGoogleImport(ctx, null);
	await interruptImport(id, groups);
	expect(await previewRows()).toEqual(rows);
	expect(await run()).toEqual(before);
	await expectBusyImport(id);
});

it("creates no person or link after a takeover during import lookup", async () => {
	const { ctx } = fixture();
	const { previewId, rows } = await preview();
	const { id } = await queueGoogleImport(ctx, {
		previewId,
		decisions: [{ position: 1, action: "new" }],
	});
	await interruptImport(id, lookup);
	expect(await ctx.db.selectFrom("person").select("id").execute()).toEqual([]);
	expect(await links()).toEqual([]);
	expect(await previewRows()).toEqual(rows);
	await expectBusyImport(id);
});

it("keeps the preview and refuses a late import report for skipped rows", async () => {
	const { ctx, control } = fixture();
	const { previewId, rows } = await preview();
	// A changed etag skips saveRow so only the final report checks ownership.
	control.google.edit("people/david", { nicknames: [{ value: "Dave" }] });
	const { id } = await queueGoogleImport(ctx, {
		previewId,
		decisions: [{ position: 1, action: "new" }],
	});
	await interruptImport(id, lookup);
	expect(await previewRows()).toEqual(rows);
	await expectBusyImport(id);
});

async function merged() {
	const { ctx } = fixture();
	const kept = await add();
	const extra = await add(person({ latin: "Meiching Lin" }));
	await send();
	await mergePeople(ctx, kept, extra, "owner");
	await send();
	const row = await ctx.db
		.selectFrom("review_item")
		.selectAll()
		.where("kind", "=", "google_merged")
		.where("status", "=", "open")
		.executeTakeFirstOrThrow();
	const { hash } = reviewPayload(row, "google_merged");
	const answer = (decision: "keep" | "delete") =>
		answerGoogle(ctx, row, { action: "google_merged", decision, hash });
	return { extra, answer };
}

async function pendingDelete() {
	const { ctx, control } = fixture();
	const { extra, answer } = await merged();
	const name = (await link(extra)).resource_name;
	// The contact disappears between lookup and DELETE. Fail the follow-up
	// read so the next answer has to verify a real pending deletion.
	control.enqueue({}, {}, { hold: "request" }, { status: 403 });
	const deleting = expect(answer("delete")).rejects.toMatchObject({ details: { status: 403 } });
	await duringHold(`/v1/${name}:deleteContact`, async () => {
		control.google.deleteContact(name);
	});
	await deleting;
	const pending = () =>
		ctx.db
			.selectFrom("auth_secret")
			.selectAll()
			.where("key", "=", pendingDeleteKey(extra))
			.executeTakeFirstOrThrow();
	const state = async () => ({
		pending: await pending(),
		questions: await questions(),
		links: await links(),
		run: await run(),
	});
	return { answer, before: await state(), state };
}

it("refuses Start over after losing the lease before its writer transaction", async () => {
	const { ctx, control } = fixture();
	const { before, state } = await pendingDelete();
	const email = "second@example.com";
	expect((await fixture().client.request("/api/google/disconnect", { method: "POST" })).ok).toBe(
		true,
	);
	control.google.email = email;
	await fixture().connect();
	await expect(
		exclusiveGoogle(ctx, async () => {
			await takeOver();
			await startOverGoogle(ctx, { email, linkEmail: before.run.linkEmail });
		}),
	).rejects.toMatchObject(busy);
	expect(await state()).toEqual(before);
});

it("keeps a pending deletion unconfirmed after a takeover during verification", async () => {
	const { ctx, control } = fixture();
	const { answer, before, state } = await pendingDelete();
	control.enqueue({}, { hold: "request" });
	const checking = expect(answer("delete")).rejects.toMatchObject(busy);
	await duringHold(lookup, takeOver);
	await checking;
	expect(await state()).toEqual(before);
	expect(
		await ctx.db
			.selectFrom("change_log")
			.select("id")
			.where("action", "=", "google_contact_deleted")
			.execute(),
	).toEqual([]);
});

it("leaves the merge question and link untouched after a takeover during Keep", async () => {
	const { control } = fixture();
	const { answer } = await merged();
	const before = { questions: await questions(), links: await links() };
	control.enqueue({}, { hold: "request" });
	const answering = expect(answer("keep")).rejects.toMatchObject(busy);
	await duringHold(lookup, takeOver);
	await answering;
	expect({ questions: await questions(), links: await links() }).toEqual(before);
});

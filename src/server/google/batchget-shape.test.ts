import { expect, it } from "vitest";
import { googleLeaseFixture } from "../../../test/helpers/google-lease.ts";
import { person } from "../../../test/helpers/people.ts";
import { editUpstreamResponse } from "../../../test/helpers/upstream-response.ts";
import { editFromDetail } from "../../shared/edit.ts";
import { mergePeople, pendingDeleteKey } from "../domain/merge.ts";
import { getPerson, savePerson } from "../domain/people.ts";
import { reviewPayload } from "../domain/review.ts";
import { answerReviewItem } from "../domain/review-actions.ts";
import { readSetting } from "../domain/settings.ts";
import { getJob } from "../jobs/queue.ts";
import { fieldNames } from "./fields.ts";
import { googleImportJob } from "./import.ts";
import { googleStatus, googleWorker, queueGoogleImport, queueReceive, queueSend } from "./jobs.ts";
import { peopleApi } from "./people.ts";

const { fixture, add, finish, send, receive, link, questions, conflict } = googleLeaseFixture();
const calls = (start: number) =>
	fixture()
		.control.requests.slice(start)
		.map(({ method, path }) => `${method} ${path}`);

async function change(id: string, patch: { nickname?: string; note?: string }) {
	const { ctx } = fixture();
	const current = await getPerson(ctx.db, id);
	const edit = { ...editFromDetail(current), ...patch };
	await savePerson(ctx, id, { edit, baseUpdatedAt: current.updatedAt }, "owner");
}

it("adds a previously absent note and keeps ordinary sync request counts", async () => {
	const { ctx, control } = fixture();
	const id = await add(person({ latin: "Indigo Example" }));
	await send();
	const { resource_name: name } = await link(id);
	control.google.edit(name, { biographies: undefined });
	await change(id, { note: "Added locally" });
	let start = control.requests.length;
	expect(await send()).toMatchObject({ updated: 1, failed: 0 });
	expect(control.google.contacts.get(name)?.biographies).toMatchObject([
		{ value: "Added locally" },
	]);
	expect(calls(start)).toEqual([
		"POST /token",
		"GET /v1/contactGroups",
		"GET /v1/people:batchGet",
		"POST /v1/people:batchUpdateContacts",
	]);
	const listing = ["POST /token", "GET /v1/people/me/connections", "GET /v1/contactGroups"];
	for (const nickname of ["First", "Second"]) {
		control.google.edit(name, { nicknames: [{ value: nickname }] });
		start = control.requests.length;
		expect(await receive()).toMatchObject({ changed: 1, failed: 0 });
		expect(calls(start)).toEqual(listing);
	}
	control.google.edit("people/new", { names: [{ givenName: "Ochre" }] });
	start = control.requests.length;
	await finish(await queueGoogleImport(ctx, null));
	expect(calls(start)).toEqual(listing);
});

const invalid = [
	["a string", { biographies: "broken" }],
	["an object", { biographies: { value: "broken" } }],
	["a string in a list", { biographies: [{ value: "Preserve" }, "broken"] }],
	["a non-time", { metadata: { sources: [{ type: "CONTACT", updateTime: "never" }] } }],
] as const;

it.each(invalid)("protects both contacts when planning reads %s", async (_, patch) => {
	const { control } = fixture();
	const { google } = control;
	const a = await add(person({ latin: "Amber Example" }));
	const b = await add(person({ latin: "Blue Example" }));
	expect(await send()).toMatchObject({ created: 2 });
	const first = await link(a);
	const second = await link(b);
	const name = first.resource_name;
	const biographies = [{ value: "Preserve" }];
	const { person: original } = google.edit(name, { biographies });
	await change(a, { nickname: "Gold" });
	await change(b, { note: "Blue note" });
	const start = control.requests.length;
	google.nextBatchGet = { name, patch };
	const result = await send();
	const remote = google.contacts.get(name);
	expect({
		failed: result?.failed,
		error: result?.error,
		updated: result?.updated,
		biographies: remote?.biographies,
		sameEtag: remote?.etag === original.etag,
		writes: calls(start).filter((call) => call.endsWith(":batchUpdateContacts")),
	}).toEqual({
		failed: 2,
		error: "upstream_failed",
		updated: 0,
		biographies,
		sameEtag: true,
		writes: [],
	});
	expect(await link(a)).toEqual(first);
	expect(await link(b)).toEqual(second);
	expect(await questions()).toEqual([]);
	expect(await send()).toMatchObject({ failed: 0, updated: 1, conflicts: 1 });
	expect(await link(a)).toEqual(first);
	const { row, answer } = await conflict();
	expect(row.person_id).toBe(a);
	await answerReviewItem(fixture().ctx, row.id, { ...answer, decision: "keep_google" }, "owner");
	expect(await send()).toMatchObject({ updated: 1, unchanged: 1 });
	expect(google.contacts.get(name)).toMatchObject({ biographies, nicknames: [{ value: "Gold" }] });
	expect(google.contacts.get(second.resource_name)?.biographies).toMatchObject([
		{ value: "Blue note" },
	]);
});

const malformed = { code: "upstream_failed", details: { reason: "malformed" } };
const badNote = { biographies: "broken" };

it("rejects malformed rows anywhere in the batch, including metadata sources", async () => {
	const { ctx, control } = fixture();
	const api = peopleApi(ctx);
	const name = "people/second";
	const first = "people/first";
	control.google.edit(first, {});
	const { person: remote } = control.google.edit(name, {});
	for (const patch of [
		...fieldNames.map((key) => ({ [key]: null })),
		{ names: [[]] },
		{ metadata: { sources: {} } },
		{ metadata: { sources: [...remote.metadata.sources, "bad"] } },
		{ metadata: { sources: [{ type: "CONTACT", updateTime: 123 }] } },
		{ metadata: { sources: [{ type: "CONTACT" }] } },
	]) {
		control.google.nextBatchGet = { name, patch };
		await expect(api.get([first, name])).rejects.toMatchObject(malformed);
	}
	expect((await api.get([first, name])).size).toBe(2);
});

it.each(invalid)("stops after a refused update when verification reads %s", async (_, patch) => {
	const { control } = fixture();
	const id = await add();
	await send();
	const before = await link(id);
	const name = before.resource_name;
	await change(id, { nickname: "Gold" });
	// Script the valid planning read so the one-shot patch hits the recheck.
	const person = control.google.contacts.get(name);
	control.enqueue({}, {}, { value: { responses: [{ person }] } }, { status: 412 });
	control.google.nextBatchGet = { name, patch };
	expect(await send()).toMatchObject({ failed: 1, updated: 0, error: "upstream_failed" });
	expect(control.requests.filter((r) => r.path.endsWith(":batchUpdateContacts"))).toMatchObject([
		{ responseStatus: 412 },
	]);
	expect(await link(id)).toEqual(before);
	expect(control.google.contacts.get(name)).toEqual(person);
	expect(await send()).toMatchObject({ failed: 0, updated: 1 });
});

it.each(invalid)("keeps a stopped link when Send again reads %s", async (_, patch) => {
	const { ctx, client, control } = fixture();
	const personId = await add();
	await send();
	const { resource_name: resourceName } = await link(personId);
	control.google.deleteContact(resourceName);
	await send();
	const [row] = await questions();
	expect.assert(row);
	await answerReviewItem(
		ctx,
		row.id,
		{
			action: "google_deleted",
			decision: "stop",
			resourceName,
		},
		"owner",
	);
	control.google.edit(resourceName, { biographies: [{ value: "Preserve" }] });
	const stopped = await link(personId);
	const again = (preview: boolean) =>
		client.request("/api/google/send-again", {
			method: "POST",
			body: JSON.stringify({ personId, resourceName, preview }),
		});
	for (const preview of [true, false]) {
		control.google.nextBatchGet = { name: resourceName, patch };
		const response = await again(preview);
		expect(response.status).toBe(502);
		expect(await response.json()).toMatchObject({ error: malformed });
		expect(await link(personId)).toEqual(stopped);
	}
	expect((await again(false)).status).toBe(200);
	expect((await link(personId)).deleted_in_google).toBe(0);
});

async function expectRetry({ id }: { id: string }) {
	const { ctx } = fixture();
	await googleWorker(ctx).idle();
	const job = await getJob(ctx.db, id);
	expect(job).toMatchObject({
		status: "queued",
		lastError: expect.stringContaining("Google returned an incomplete response"),
	});
	return id;
}

it.each(invalid)(
	"leaves full receive and preview uncommitted when a missing link returns %s",
	async (_, patch) => {
		const { ctx, control, advance } = fixture();
		const id = await add();
		await send();
		const before = await link(id);
		const name = before.resource_name;
		const renamed = control.google.rename(name);
		control.google.edit("people/new", { names: [{ givenName: "Amber" }] });
		control.google.nextBatchGet = { name, patch };
		const preview = await expectRetry(await queueGoogleImport(ctx, null));
		expect(await ctx.db.selectFrom("google_import").selectAll().execute()).toEqual([]);
		advance(6000);
		await finish({ id: preview });
		expect(await googleImportJob(ctx.db, preview)).toMatchObject({ count: 1 });
		control.google.nextBatchGet = { name, patch };
		const job = await expectRetry(await queueReceive(ctx));
		expect((await readSetting(ctx.db, "googleRun")).syncToken).toBeUndefined();
		expect(await link(id)).toEqual(before);
		expect(await questions()).toEqual([]);
		advance(6000);
		await finish({ id: job });
		expect((await link(id)).resource_name).toBe(renamed);
		expect((await googleStatus(ctx)).lastReceive).toMatchObject({ failed: 0, unlinked: 1 });
	},
);

it.each([...invalid, ["invalid birthdays", { birthdays: "bad" }] as const])(
	"saves neither import row when apply reads %s",
	async (_, patch) => {
		const { ctx, control, advance } = fixture();
		for (const givenName of ["Amber", "Blue"]) {
			control.google.edit(`people/${givenName}`, { names: [{ givenName }] });
		}
		const preview = await queueGoogleImport(ctx, null);
		await finish(preview);
		const rows = () => ctx.db.selectFrom("google_import").selectAll().orderBy("position").execute();
		const before = await rows();
		control.google.nextBatchGet = { name: "people/Blue", patch };
		const job = await expectRetry(
			await queueGoogleImport(ctx, {
				previewId: preview.id,
				decisions: [1, 2].map((position) => ({ position, action: "new" as const })),
			}),
		);
		expect(await rows()).toEqual(before);
		expect(await ctx.db.selectFrom("person").select("id").execute()).toEqual([]);
		expect(await ctx.db.selectFrom("google_link").selectAll().execute()).toEqual([]);
		advance(6000);
		await finish({ id: job });
		expect(await googleImportJob(ctx.db, job)).toMatchObject({ saved: 2 });
		expect(await rows()).toEqual([]);
	},
);

it("keeps the deletion question open when a restored link cannot be checked", async () => {
	const { ctx, control } = fixture();
	const id = await add();
	await send();
	const before = await link(id);
	const name = before.resource_name;
	control.google.deleteContact(name);
	await send();
	const [row] = await questions();
	expect.assert(row);
	control.google.edit(name, {});
	control.google.nextBatchGet = { name, patch: badNote };
	const answer = () =>
		answerReviewItem(
			ctx,
			row.id,
			{
				action: "google_deleted",
				decision: "recreate",
				resourceName: name,
			},
			"owner",
		);
	await expect(answer()).rejects.toMatchObject(malformed);
	expect(await questions()).toEqual([row]);
	expect(await link(id)).toEqual(before);
	control.google.deleteContact(name);
	await answer();
	expect(await questions()).toMatchObject([{ status: "resolved" }]);
});

it("preserves a conflict during both the initial and verification reads of Send mine", async () => {
	const { ctx, control } = fixture();
	const id = await add(person({ latin: "Gold Example" }, { nickname: "Initial" }));
	await send();
	const name = (await link(id)).resource_name;
	await change(id, { nickname: "Mine" });
	const remote = control.google.edit(name, { nicknames: [{ value: "Theirs" }] });
	await send();
	const before = await link(id);
	const { row, answer } = await conflict();
	const choose = () => answerReviewItem(ctx, row.id, { ...answer, decision: "send_mine" }, "owner");
	control.google.nextBatchGet = { name, patch: badNote };
	await expect(choose()).rejects.toMatchObject(malformed);
	expect(await questions()).toEqual([row]);
	control.enqueue({}, { value: { responses: [remote] } }, {}, { status: 412 });
	control.google.nextBatchGet = { name, patch: badNote };
	await expect(choose()).rejects.toMatchObject(malformed);
	expect(await questions()).toEqual([row]);
	expect(await link(id)).toEqual(before);
	expect(control.google.contacts.get(name)).toEqual(remote.person);
	await choose();
	expect(control.google.contacts.get(name)?.nicknames).toMatchObject([{ value: "Mine" }]);
});

it("protects the extra Google contact through merge review, DELETE recheck and pending lookup", async () => {
	const { ctx, control, advance } = fixture();
	const kept = await add();
	const extra = await add(person({ latin: "Blue Example" }));
	const other = await add(person({ latin: "Amber Example" }));
	await send();
	await mergePeople(ctx, kept, extra, "owner");
	await send();
	const [row] = await questions();
	expect.assert(row);
	const { hash, linkedResourceName: name } = reviewPayload(row, "google_merged");
	const remove = () =>
		answerReviewItem(
			ctx,
			row.id,
			{
				action: "google_merged",
				decision: "delete",
				hash,
			},
			"owner",
		);
	const pending = () =>
		ctx.db
			.selectFrom("auth_secret")
			.select("key")
			.where("key", "=", pendingDeleteKey(extra))
			.executeTakeFirst();
	const before = await link(extra);
	// A competing owner is checked in a separate batch before allowing the delete.
	for (const target of [name, (await link(other)).resource_name]) {
		control.google.nextBatchGet = { name: target, patch: badNote };
		await expect(remove()).rejects.toMatchObject(malformed);
		expect(control.requests.some((r) => r.method === "DELETE")).toBe(false);
	}
	const responses = [name, (await link(kept)).resource_name].map((key) => ({
		person: control.google.contacts.get(key),
	}));
	control.enqueue(
		{},
		{ value: { responses } },
		{},
		{ status: 404, value: { error: { status: "NOT_FOUND" } } },
	);
	control.google.nextBatchGet = { name, patch: badNote };
	await expect(remove()).rejects.toMatchObject(malformed);
	expect(await pending()).toBeDefined();
	control.google.nextBatchGet = { name, patch: badNote };
	await expect(remove()).rejects.toMatchObject(malformed);
	control.google.nextBatchGet = { name, patch: badNote };
	const job = await expectRetry(await queueSend(ctx));
	expect(await pending()).toBeDefined();
	expect(await questions()).toEqual([row]);
	expect(await link(extra)).toEqual(before);
	expect(control.google.contacts.has(name)).toBe(true);
	advance(6000);
	await finish({ id: job });
	expect(await pending()).toBeUndefined();
	expect(control.requests.filter((r) => r.method === "DELETE")).toHaveLength(1);
});

it("does not preview malformed birthdays from a connections page", async () => {
	const { ctx, control, advance } = fixture();
	control.google.edit("people/new", { names: [{ givenName: "Amber" }], birthdays: {} });
	const job = await expectRetry(await queueGoogleImport(ctx, null));
	expect(await ctx.db.selectFrom("google_import").selectAll().execute()).toEqual([]);
	control.google.edit("people/new", { birthdays: [{ text: "May" }] });
	advance(6000);
	await finish({ id: job });
	expect(await googleImportJob(ctx.db, job)).toMatchObject({ count: 1 });
});

it.each(["contactGroups", "clientData"])("blocks label writes for malformed %s", async (field) => {
	const { ctx, control, url } = fixture();
	await add(
		person(
			{ latin: "Gold Example" },
			{
				tags: [{ name: "Amber", category: "custom", source: "user" }],
			},
		),
	);
	const other = { key: "color", value: "gold" };
	const group = control.google.addGroup("Amber", [other]);
	ctx.config.googleTestOrigin = await editUpstreamResponse(url, (body, path) => {
		if (path.pathname !== "/v1/contactGroups") return;
		if (field === "contactGroups") body.contactGroups = {};
		else body.contactGroups = [{ ...group, clientData: "bad" }];
	});
	const start = control.requests.length;
	expect(await send()).toMatchObject({ failed: 1, error: "upstream_failed" });
	expect(calls(start)).toEqual(["POST /token", "GET /v1/contactGroups"]);
	expect(group.clientData).toEqual([other]);
	ctx.config.googleTestOrigin = url;
	expect(await send()).toMatchObject({ created: 1, failed: 0 });
	expect(group.clientData).toContainEqual(other);
});

it("keeps an unconfirmed create pending when the returned person has malformed fields", async () => {
	const { ctx, control, url } = fixture();
	await add();
	ctx.config.googleTestOrigin = await editUpstreamResponse(url, (body) => {
		if (Array.isArray(body.createdPeople)) body.createdPeople[0].person.names = "bad";
	});
	expect(await send()).toMatchObject({ created: 0, failed: 1, error: "upstream_failed" });
	expect(control.google.contacts.size).toBe(1);
	expect(await ctx.db.selectFrom("google_link").selectAll().execute()).toEqual([]);
	expect((await readSetting(ctx.db, "googleRun")).pending).toBe(1);
	await expect(queueSend(ctx)).rejects.toMatchObject({ code: "conflict" });
});

it("keeps the old agreement after a committed update returns a malformed person", async () => {
	const { ctx, control, url } = fixture();
	const id = await add();
	await send();
	const before = await link(id);
	await change(id, { note: "Gold" });
	ctx.config.googleTestOrigin = await editUpstreamResponse(url, (body) => {
		if (body.updateResult) {
			const result = body.updateResult as Record<string, { person: Record<string, unknown> }>;
			const updated = result[before.resource_name];
			if (updated) updated.person.biographies = [null];
		}
	});
	expect(await send()).toMatchObject({ updated: 0, failed: 1, error: "upstream_failed" });
	expect(await link(id)).toEqual(before);
	expect(control.google.contacts.get(before.resource_name)?.biographies).toMatchObject([
		{ value: "Gold" },
	]);
	ctx.config.googleTestOrigin = url;
	expect(await send()).toMatchObject({ failed: 0 });
	expect((await link(id)).baseline_json).not.toBe(before.baseline_json);
});

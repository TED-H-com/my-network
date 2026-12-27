import { expect, it, vi } from "vitest";
import { z } from "zod";
import { googleFixture } from "../../../test/helpers/google.ts";
import { contact, person } from "../../../test/helpers/people.ts";
import {
	googleImportJobSchema,
	googleImportPreviewSchema,
	type ImportDecision,
} from "../../shared/api.ts";
import { createApiToken } from "../auth/tokens.ts";
import { saveOrganization } from "../domain/organizations.ts";
import { getPerson, savePerson } from "../domain/people.ts";
import { readSetting, writeSetting } from "../domain/settings.ts";
import { createTag } from "../domain/tags.ts";
import * as queue from "../jobs/queue.ts";
import { getJob } from "../jobs/queue.ts";
import { googleStatus, googleWorker, queueGoogleImport, queueReceive, queueSend } from "./jobs.ts";
import { exclusiveGoogle } from "./lease.ts";
import { linkIdentity, readBaseline } from "./mapping.ts";

const fixture = googleFixture();
const root = "/api/google/import";
const links = () => fixture().ctx.db.selectFrom("google_link").selectAll().execute();
const stored = () => fixture().ctx.db.selectFrom("google_import").selectAll().execute();
const membership = (contactGroupResourceName: string) => ({
	contactGroupMembership: { contactGroupResourceName },
});
const memberships = [membership("contactGroups/myContacts")];
async function work(id: string) {
	const { ctx } = fixture();
	await googleWorker(ctx).idle();
	const job = await getJob(ctx.db, id);
	expect(job.status, job.lastError).toBe("done");
}
async function job(path: string, body?: unknown) {
	const { client } = fixture();
	const queued = await client.request(root + path, {
		method: "POST",
		body: JSON.stringify(body ?? null),
	});
	expect(queued.status).toBe(202);
	const { id } = z.object({ id: z.string() }).parse(await queued.json());
	await work(id);
	return googleImportJobSchema.parse(await (await client.request(`${root}/jobs/${id}`)).json());
}
async function preview() {
	await job("/preview");
	return googleImportPreviewSchema.parse(
		await (await fixture().client.request(`${root}/preview`)).json(),
	);
}
async function apply(previewId: string, decisions: ImportDecision[]) {
	const { report } = await job("/apply", { previewId, decisions });
	if (!report) throw new Error("Missing report");
	expect(await stored()).toEqual([]);
	return report;
}
async function send() {
	const { ctx } = fixture();
	await work((await queueSend(ctx)).id);
	return (await googleStatus(ctx)).last;
}
async function receive() {
	const { ctx } = fixture();
	await work((await queueReceive(ctx)).id);
	return (await googleStatus(ctx)).lastReceive;
}

it("previews every page, excludes stopped and renamed links, and finds stored and peer duplicates", async () => {
	const { ctx, connect, control } = fixture();
	await connect();
	await savePerson(
		ctx,
		null,
		{ edit: person({ latin: "Ember Moss" }), baseUpdatedAt: null },
		"owner",
	);
	await send();
	const [link] = await links();
	if (!link) throw new Error("Missing link");
	await ctx.db.updateTable("google_link").set({ deleted_in_google: 1 }).execute();
	control.google.rename(link.resource_name);
	for (let i = 0; i < 1000; i++)
		control.google.edit(`people/page${i}`, { names: [{ familyName: `Synthetic${i}` }] });
	control.google.edit("people/last", { names: [{ givenName: "Ember", familyName: "Moss" }] });
	control.google.edit("people/peer", { names: [{ givenName: "Ember", familyName: "Moss" }] });
	const result = await preview();
	expect(result.contacts).toHaveLength(1002);
	expect(result.contacts.at(-1)).toMatchObject({
		duplicatePosition: 1001,
		candidates: [{ personId: link.person_id }],
	});
	expect(result.contacts.at(-2)?.duplicatePosition).toBe(1002);
	expect((await googleStatus(ctx)).importPreview).toEqual({
		count: 1002,
		at: ctx.now().toISOString(),
	});
	expect(await links()).toEqual([{ ...link, deleted_in_google: 1 }]);
});

it("imports bilingual fields, verbatim addresses, birthdays and only managed labels", async () => {
	const {
		ctx,
		connect,
		control: { google },
	} = fixture();
	await connect();
	const tag = await createTag(ctx, { name: "West", category: "region" }, "owner");
	const managed = google.addGroup("West", [{ key: "myNetworkTag", value: tag.id }]);
	const other = google.addGroup("Private");
	const { person: source } = google.edit("people/fern", {
		names: [{ familyName: "林 Lin", givenName: "安 Faye", phoneticFamilyName: "リン" }],
		nicknames: [{ value: "F" }],
		organizations: [
			{ name: "Fable", department: "Research", title: "主任 / 經理" },
			{ name: "Kite", title: "Artist" },
		],
		emailAddresses: [{ type: "work", value: "fern@example.test" }],
		phoneNumbers: [{ type: "mobile", value: "+886912345678,345" }],
		urls: [{ value: "https://example.test/profile", type: "profile" }],
		addresses: [{ formattedValue: "4 Fern Lane\nSuite B", streetAddress: "4 Fern Lane" }],
		birthdays: [{ date: { day: 2, month: 3 } }],
		biographies: [{ value: "Synthetic note" }],
		memberships: [...memberships, membership(managed.resourceName), membership(other.resourceName)],
	});
	const { contacts, previewId } = await preview();
	expect(contacts[0]).toMatchObject({
		summary: { name: { local: "林安", latin: "Faye Lin" }, email: "fern@example.test" },
		counts: { tags: 1, roles: 2, contacts: 4 },
		extras: [{ label: "Birthday", value: "--03-02" }],
	});
	expect((await stored())[0]).toMatchObject({
		resource_name: source.resourceName,
		etag: source.etag,
	});
	const report = await apply(previewId, [{ position: 1, action: "new" }]);
	expect(report.failed).toEqual([]);
	const saved = await getPerson(ctx.db, report.created[0]?.personId ?? "");
	expect(saved).toMatchObject({
		nickname: "F",
		reading: "リン",
		tags: [{ id: tag.id, category: "region" }],
	});
	expect(saved.note).toContain("Synthetic note");
	expect(saved.note).toContain("--03-02");
	expect(saved.identities[0]?.titles).toHaveLength(2);
	expect(saved.identities[0]?.contacts[0]?.value).toBe("fern@example.test");
	expect(saved.contacts).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ kind: "mobile", extension: "345" }),
			expect.objectContaining({ kind: "website", value: "https://example.test/profile" }),
			expect.objectContaining({ kind: "address", valueLatin: "4 Fern Lane\nSuite B" }),
		]),
	);
	expect(await receive()).toMatchObject({ changed: 0 });
});

it("creates, merges and skips with import history, baseline identities and only differing writes", async () => {
	const { ctx, connect, control } = fixture();
	await connect();
	const { google } = control;
	const original = await savePerson(
		ctx,
		null,
		{
			edit: person(
				{ latin: "Pine Reed" },
				{ contacts: [contact("email", "reed@example.test")], note: "Before" },
			),
			baseUpdatedAt: null,
		},
		"owner",
	);
	const exact = google.edit("people/exact", {
		names: [{ givenName: "Aster", familyName: "Frost" }],
		emailAddresses: [{ type: "Home", value: "frost@example.test" }],
		memberships,
	}).person;
	const merge = google.edit("people/merge", {
		names: [{ givenName: "Pine", familyName: "Reed" }],
		emailAddresses: [{ type: "Home", value: "reed@example.test" }],
		memberships,
		biographies: [{ value: "Incoming" }],
	}).person;
	google.edit("people/skip", { names: [{ unstructuredName: "商務部Sales" }] });
	expect(await receive()).toMatchObject({ unlinked: 3 });
	const { previewId, contacts } = await preview();
	expect(contacts[2]?.summary.name).toEqual({ local: "商務部Sales", latin: "" });
	const report = await apply(previewId, [
		{ position: 1, action: "new" },
		{ position: 2, action: "merge", personId: original.id },
		{ position: 3, action: "skip" },
	]);
	expect(report).toMatchObject({
		created: [{ position: 1 }],
		merged: [{ position: 2, personId: original.id }],
		skipped: [3],
		failed: [],
	});
	expect((await googleStatus(ctx)).lastReceive?.unlinked).toBe(1);
	expect((await googleStatus(ctx)).importPreview).toBeUndefined();
	expect(
		await ctx.db
			.selectFrom("change_log")
			.select("action")
			.where("action", "=", "import")
			.where("entity_type", "=", "person")
			.execute(),
	).toHaveLength(2);
	const saved = await links();
	expect(saved).toHaveLength(2);
	for (const copy of [exact, merge]) {
		const link = saved.find((l) => l.resource_name === copy.resourceName);
		expect(link?.etag).toBe(copy.etag);
		expect(linkIdentity(link?.baseline_json ?? "")).toBeTruthy();
		expect(readBaseline(link?.baseline_json).names).toMatchObject({ google: expect.any(Array) });
	}
	expect(await receive()).toMatchObject({ changed: 0 });
	expect(await send()).toMatchObject({ created: 0, updated: 1, unchanged: 1, conflicts: 0 });
	expect(google.contacts.get(exact.resourceName)).toEqual(exact);
	expect(google.contacts.get(merge.resourceName)).toMatchObject({
		names: [{ givenName: "Pine", familyName: "Reed" }],
		emailAddresses: [{ type: "Home", value: "reed@example.test" }],
		biographies: [{ value: expect.stringContaining("Before") }],
	});
	expect(control.requests.filter((r) => r.path.endsWith(":batchUpdateContacts"))).toHaveLength(1);
	expect(await send()).toMatchObject({ updated: 0 });
	expect(await receive()).toMatchObject({ changed: 0 });
});

it("skips changed, missing and meanwhile linked resources without saving people", async () => {
	const {
		ctx,
		connect,
		control: { google },
	} = fixture();
	await connect();
	for (const name of ["Changed", "Missing", "Claimed"])
		google.edit(`people/${name}`, { names: [{ familyName: name }] });
	const { previewId } = await preview();
	google.edit("people/Changed", { nicknames: [{ value: "New" }] });
	google.deleteContact("people/Missing");
	await savePerson(ctx, null, { edit: person({ latin: "Other" }), baseUpdatedAt: null }, "owner");
	await send();
	await ctx.db.updateTable("google_link").set({ resource_name: "people/Claimed" }).execute();
	const report = await apply(
		previewId,
		[1, 2, 3].map((position) => ({ position, action: "new" })),
	);
	expect(report).toMatchObject({
		created: [],
		merged: [],
		skipped: [1, 2, 3],
		notices: [
			{ reason: "google_changed" },
			{ reason: "google_changed" },
			{ reason: "resource_linked" },
		],
	});
	expect(await ctx.db.selectFrom("person").select("id").execute()).toHaveLength(1);
});

it("merges only when chosen and preserves an existing person link", async () => {
	const {
		ctx,
		connect,
		control: { google },
	} = fixture();
	await connect();
	const original = await savePerson(
		ctx,
		null,
		{ edit: person({ latin: "Cedar Lake" }), baseUpdatedAt: null },
		"owner",
	);
	await send();
	const before = await links();
	google.edit("people/extra", {
		names: [{ familyName: "Lake", givenName: "Cedar" }],
		biographies: [{ value: "Extra note" }],
	});
	const { previewId } = await preview();
	expect(
		await apply(previewId, [{ position: 1, action: "merge", personId: original.id }]),
	).toMatchObject({
		merged: [{ personId: original.id }],
		notices: [{ position: 1, reason: "person_linked" }],
	});
	expect(await links()).toEqual(before);
	expect((await getPerson(ctx.db, original.id)).note).toContain("Extra note");
	expect((await googleStatus(ctx)).unlinkedRead?.unlinked).toBe(1);
});

it("rejects concurrent jobs, stale decisions and token access, then clears previews on disconnect", async () => {
	const {
		ctx,
		client,
		connect,
		control: { google },
	} = fixture();
	await connect();
	google.edit("people/test", { names: [{ familyName: "Blossom" }] });
	const { id } = await queueGoogleImport(ctx, null);
	await expect(queueReceive(ctx)).rejects.toMatchObject({ code: "busy" });
	await expect(queueSend(ctx)).rejects.toMatchObject({ code: "busy" });
	await work(id);
	for (const scope of ["read", "write"] as const) {
		const { token } = await createApiToken(ctx.db, ctx.now().toISOString(), { scope, name: scope });
		const headers = { Authorization: `Bearer ${token}` };
		for (const [path, method] of [
			["/preview", "GET"],
			["/preview", "POST"],
			["/apply", "POST"],
			[`/jobs/${id}`, "GET"],
		] as const) {
			expect((await client.anonymous(root + path, { headers, method })).status).toBe(403);
		}
		const status = await (await client.anonymous("/api/google/status", { headers })).text();
		expect(status).toContain("importPreview");
		expect(status).not.toContain("Blossom");
	}
	await preview();
	await expect(queueGoogleImport(ctx, { previewId: id, decisions: [] })).rejects.toMatchObject({
		code: "conflict",
	});
	await client.request("/api/google/disconnect", { method: "POST" });
	expect(await stored()).toEqual([]);
});

it("forgets the preview when starting over with another account", async () => {
	const {
		client,
		connect,
		control: { google },
	} = fixture();
	await connect();
	const linkEmail = google.email;
	google.edit("people/test", { names: [{ familyName: "Blossom" }] });
	await receive();
	await preview();
	google.email = "new-owner@example.test";
	const { ctx } = fixture();
	const auth = await readSetting(ctx.db, "googleAuth");
	await writeSetting(ctx.db, ctx.now().toISOString(), "googleAuth", {
		...auth,
		email: google.email,
	});
	const response = await client.request("/api/google/start-over", {
		method: "POST",
		body: JSON.stringify({ email: google.email, linkEmail, confirmed: true }),
	});
	expect(response.status).toBe(204);
	expect(await stored()).toEqual([]);
});

it("uses the chosen organization, rolls back a missing choice and skips omitted rows", async () => {
	const {
		ctx,
		connect,
		control: { google },
	} = fixture();
	await connect();
	const picked = await saveOrganization(
		ctx,
		null,
		{
			name: { local: "", latin: "Quiet Grove" },
			kind: "company",
			baseUpdatedAt: null,
			website: "",
			note: "",
		},
		"owner",
	);
	for (const familyName of ["Petal", "Wind", "Shade"])
		google.edit(`people/${familyName}`, {
			names: [{ familyName }],
			organizations: [{ name: "Frost Hill" }],
		});
	const { previewId } = await preview();
	const report = await apply(previewId, [
		{ position: 1, action: "new", organizationIds: [picked.id] },
		{ position: 2, action: "new", organizationIds: ["missing"] },
	]);
	expect(report).toMatchObject({
		created: [{ position: 1 }],
		skipped: [3],
		failed: [{ position: 2, reason: "organization_missing" }],
	});
	expect(
		(await getPerson(ctx.db, report.created[0]?.personId ?? "")).identities[0]?.organization?.id,
	).toBe(picked.id);
	expect(await links()).toHaveLength(1);
	expect(await ctx.db.selectFrom("person").select("id").execute()).toHaveLength(1);
});

it("reports a held Google lease and never reads contacts while busy", async () => {
	const { ctx, client, connect, control } = fixture();
	await connect();
	const { id } = await queueGoogleImport(ctx, null);
	await ctx.db.updateTable("job").set({ max_attempts: 1 }).where("id", "=", id).execute();
	await exclusiveGoogle(ctx, () => googleWorker(ctx).idle());
	expect(await (await client.request(`${root}/jobs/${id}`)).json()).toMatchObject({
		status: "failed",
		error: "busy",
		reason: "google_busy",
	});
	expect(control.requests.some((r) => r.path.endsWith("/connections"))).toBe(false);
});

it("keeps the report and writes no Google update for an exact import after a lost job acknowledgement", async () => {
	const { ctx, client, connect, control, advance } = fixture();
	await connect();
	control.google.edit("people/exact", {
		names: [{ familyName: "Bloom", givenName: "Echo" }],
		memberships,
	});
	const { previewId } = await preview();
	const { id } = await queueGoogleImport(ctx, {
		previewId,
		decisions: [{ position: 1, action: "new" }],
	});
	using complete = vi
		.spyOn(queue, "completeJob")
		.mockRejectedValueOnce(new Error("Lost acknowledgement"));
	await googleWorker(ctx).idle();
	expect(await stored()).toEqual([]);
	expect((await getJob(ctx.db, id)).status).toBe("queued");
	advance(5001);
	await work(id);
	expect(complete).toHaveBeenCalledTimes(2);
	const result = await (await client.request(`${root}/jobs/${id}`)).json();
	expect(result).toMatchObject({ report: { created: [{ position: 1 }], skipped: [] } });
	expect(await receive()).toMatchObject({ changed: 0 });
	expect(await send()).toMatchObject({ unchanged: 1, updated: 0, created: 0 });
	expect(control.requests.some((r) => r.path.endsWith(":batchUpdateContacts"))).toBe(false);
});

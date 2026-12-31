import { createWriteStream } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { googleFixture } from "../../../test/helpers/google.ts";
import { contact, identity, person } from "../../../test/helpers/people.ts";
import { duringRead } from "../../../test/helpers/runtime.ts";
import { Hold, readsTable } from "../../../test/helpers/staging.ts";
import { held } from "../../../tools/mock-upstream/testkit.ts";
import {
	googleImportJobSchema,
	googleImportPreviewSchema,
	type ImportDecision,
} from "../../shared/api.ts";
import { editFromDetail } from "../../shared/edit.ts";
import { createApiToken } from "../auth/tokens.ts";
import { restoreBackup, writeBackup } from "../backup/index.ts";
import { schemaVersion } from "../db/connect.ts";
import * as imports from "../domain/import.ts";
import { archivePerson, deletePerson } from "../domain/lifecycle.ts";
import { mergePeople, undoMergePeople } from "../domain/merge.ts";
import { saveOrganization } from "../domain/organizations.ts";
import { getPerson, savePerson } from "../domain/people.ts";
import { reviewPayload } from "../domain/review.ts";
import { answerReviewItem } from "../domain/review-actions.ts";
import { readSetting, writeSetting } from "../domain/settings.ts";
import { createTag, mergeTags } from "../domain/tags.ts";
import * as queue from "../jobs/queue.ts";
import { getJob } from "../jobs/queue.ts";
import { readGooglePreview } from "./import.ts";
import {
	cancelSend,
	dailySend,
	googleStatus,
	googleWorker,
	queueGoogleImport,
	queueReceive,
	queueSend,
} from "./jobs.ts";
import { exclusiveGoogle } from "./lease.ts";
import { linkIdentity, readAgreement, readBaseline } from "./mapping.ts";
import { refreshGoogle } from "./oauth.ts";
import { batchSize } from "./people.ts";

const fixture = googleFixture();
const root = "/api/google/import";
const links = () => fixture().ctx.db.selectFrom("google_link").selectAll().execute();
const stored = () =>
	fixture().ctx.db.selectFrom("google_import").selectAll().orderBy("position").execute();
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
	return result(id);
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

const updates = () =>
	fixture().control.requests.filter((r) => r.path.endsWith(":batchUpdateContacts"));
const writes = () =>
	fixture().control.requests.filter((r) => r.path.startsWith("/v1/") && r.method !== "GET");
async function compareUnchanged() {
	// An equal updateTime would bypass the field comparisons in receive.
	const { google } = fixture().control;
	for (const name of google.contacts.keys()) google.edit(name, {});
	expect(await receive()).toMatchObject({ changed: 0 });
}
async function enableDaily() {
	const { ctx } = fixture();
	await writeSetting(ctx.db, ctx.now().toISOString(), "googleOptions", {
		tagIds: null,
		daily: true,
	});
}
async function unchangedSends(count = 1) {
	const { ctx, advance } = fixture();
	await compareUnchanged();
	const manual = await send();
	expect(updates()).toHaveLength(0);
	expect(manual).toMatchObject({ updated: 0, unchanged: count, conflicts: 0, created: 0 });
	await enableDaily();
	advance(86400000);
	await dailySend(ctx);
	await googleWorker(ctx).idle();
	const { last, lastReceive } = await googleStatus(ctx);
	expect(last?.jobId).not.toBe(manual?.jobId);
	expect(lastReceive).toMatchObject({ jobId: last?.jobId, changed: 0 });
	expect(last).toMatchObject({ updated: 0, unchanged: count, conflicts: 0, created: 0 });
	expect(updates()).toHaveLength(0);
}
async function editImported(change: (edit: ReturnType<typeof editFromDetail>) => void) {
	const { ctx } = fixture();
	const saved = await getPerson(ctx.db, (await links())[0]?.person_id ?? "");
	const edit = editFromDetail(saved);
	change(edit);
	await savePerson(ctx, saved.id, { edit, baseUpdatedAt: saved.updatedAt }, "owner");
}
const create = (position: number) => ({ position, action: "new" as const });
async function result(id: string) {
	return googleImportJobSchema.parse(
		await (await fixture().client.request(`${root}/jobs/${id}`)).json(),
	);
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

it("keeps a folded managed label when Google imports both tag links in the same millisecond", async () => {
	const {
		ctx,
		connect,
		control: { google },
		advance,
	} = fixture();
	await connect();
	for (const name of ["customer", "client"]) {
		const tag = await createTag(ctx, { name, category: "custom" }, "owner");
		const group = google.addGroup(name, [{ key: "myNetworkTag", value: tag.id }]);
		google.edit(`people/${name}`, {
			names: [{ givenName: name }],
			memberships: [...memberships, membership(group.resourceName)],
		});
	}
	const { previewId, contacts } = await preview();
	const { created } = await apply(
		previewId,
		contacts.map(({ position }) => ({ position, action: "new" })),
	);
	const [keeper, source] = created.map((row) => row.personId);
	expect.assert(keeper && source);
	const tagLink = (id: string) =>
		ctx.db
			.selectFrom("person_tag")
			.selectAll()
			.where("person_id", "=", id)
			.executeTakeFirstOrThrow();
	const own = await tagLink(keeper);
	const copied = await tagLink(source);
	expect(own.source).toBe("user");
	expect(copied).toMatchObject({ created_at: own.created_at, source: own.source });
	advance(1000);
	await mergePeople(ctx, keeper, source, "owner");
	await mergeTags(ctx, copied.tag_id, own.tag_id, "owner");
	expect(await undoMergePeople(ctx, source, "owner")).toEqual({ keptId: keeper });
	expect(await tagLink(keeper)).toEqual({ ...own, tag_id: copied.tag_id });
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
	const absent = await createTag(ctx, { name: "East", category: "region" }, "owner");
	google.addGroup("East", [{ key: "myNetworkTag", value: absent.id }]);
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
	expect(saved.identities.map((role) => role.contacts.map((c) => c.value))).toEqual([[], []]);
	expect(saved.contacts).toContainEqual(
		expect.objectContaining({ kind: "email", value: "fern@example.test", label: "公司" }),
	);
	expect(saved.contacts).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ kind: "mobile", extension: "345" }),
			expect.objectContaining({ kind: "website", value: "https://example.test/profile" }),
			expect.objectContaining({ kind: "address", valueLatin: "4 Fern Lane\nSuite B" }),
		]),
	);
	await unchangedSends();
	const before = google.contacts.get(source.resourceName);
	await editImported((edit) => {
		const title = edit.identities[1]?.titles[0];
		if (title) title.title.latin = "Illustrator";
	});
	expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
	const after = google.contacts.get(source.resourceName);
	expect(after?.biographies).toMatchObject([{ value: expect.stringContaining("Illustrator") }]);
	expect(after?.organizations).toEqual(before?.organizations);
	expect(after?.birthdays).toEqual(before?.birthdays);
});

it.each([
	{ count: 0, type: "work", label: "公司", inRole: false },
	{ count: 1, type: "work", label: "公司", inRole: true },
	{ count: 2, type: "home", label: "住家", inRole: false },
	{ count: 3, type: "work", label: "公司", inRole: false },
])("places a $type email with $count organizations", async ({ count, type, label, inRole }) => {
	const { ctx, connect, control } = fixture();
	await connect();
	const email = { type, value: "willow@example.test" };
	control.google.edit("people/willow", {
		names: [{ givenName: "Willow" }],
		organizations: [{ name: "Fable" }, { name: "Kite" }, { name: "Quill" }].slice(0, count),
		emailAddresses: [email],
		memberships,
	});
	const { contacts, previewId } = await preview();
	expect(contacts[0]?.sharedWork).toBe(count === 3 ? true : undefined);
	const report = await apply(previewId, [create(1)]);
	const saved = await getPerson(ctx.db, report.created[0]?.personId ?? "");
	const expected = [{ kind: "email", label, value: email.value }];
	expect(saved.identities).toHaveLength(count);
	expect(saved.identities.flatMap((role) => role.contacts)).toMatchObject(inRole ? expected : []);
	expect(saved.contacts).toMatchObject(inRole ? [] : expected);
	await unchangedSends();
});

it("keeps an unrecognized work label even if Google also gives a localized label", async () => {
	const { ctx, connect, control } = fixture();
	await connect();
	control.google.edit("people/sage", {
		names: [{ givenName: "Sage" }],
		organizations: [{ name: "Quill" }, {}],
		phoneNumbers: [{ type: "office", formattedType: "Bureau", value: "+1 202 555 0143" }],
		memberships,
	});
	const { contacts, previewId } = await preview();
	expect(contacts[0]?.sharedWork).toBe(true);
	const report = await apply(previewId, [create(1)]);
	const saved = await getPerson(ctx.db, report.created[0]?.personId ?? "");
	expect(saved.contacts).toMatchObject([{ kind: "phone", label: "office" }]);
	await unchangedSends();
});

async function moveFirstToSecondRole() {
	await editImported((edit) => {
		const point = edit.contacts.shift();
		const role = edit.identities[1];
		expect.assert(point && role);
		role.contacts.push(point);
	});
}

it("keeps shared work details linked and sends an owner move to the second role once", async () => {
	const { ctx, connect, control } = fixture();
	await connect();
	const name = "people/sparrow";
	const email = { type: "work", value: "sparrow@example.test" };
	const phone = { type: "workFax", value: "+1 202 555 0143,42" };
	const organizations = [{ name: "Quill" }, { name: "Fable" }];
	control.google.edit(name, {
		names: [{ givenName: "Sparrow" }],
		organizations,
		emailAddresses: [email],
		phoneNumbers: [phone],
		memberships,
	});
	const { contacts, previewId } = await preview();
	expect(contacts[0]?.sharedWork).toBe(true);
	expect(JSON.parse((await stored())[0]?.contact_json ?? "{}").sources).toMatchObject({
		emailAddresses: [{ row: 0, work: false, index: 0 }],
		phoneNumbers: [{ row: 0, work: false, index: 1 }],
	});
	const report = await apply(previewId, [create(1)]);
	const saved = await getPerson(ctx.db, report.created[0]?.personId ?? "");
	expect(saved.contacts).toMatchObject([
		{ kind: "email", value: email.value, label: "公司" },
		{ kind: "fax", label: "公司傳真", extension: "42" },
	]);
	expect(readBaseline((await links())[0]?.baseline_json)).toMatchObject({
		emailAddresses: { carried: { 0: email }, contactIds: [saved.contacts[0]?.id] },
		phoneNumbers: { carried: { 0: phone }, contactIds: [saved.contacts[1]?.id] },
	});
	expect(await send()).toMatchObject({ unchanged: 1, updated: 0, conflicts: 0 });
	expect(writes()).toHaveLength(0);
	await compareUnchanged();
	expect((await googleStatus(ctx)).conflicts).toBe(0);
	await moveFirstToSecondRole();
	expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
	expect(writes()).toMatchObject([{ path: "/v1/people:batchUpdateContacts" }]);
	expect(control.google.contacts.get(name)).toMatchObject({
		emailAddresses: [{ type: "公司", value: email.value }],
		phoneNumbers: [phone],
		organizations,
	});
	await compareUnchanged();
	expect(await job("/preview")).toMatchObject({ count: 0 });
	expect(await send()).toMatchObject({ unchanged: 1 });
	expect(writes()).toHaveLength(1);
});

async function takeUpdate() {
	const { ctx } = fixture();
	expect(await receive()).toMatchObject({ changed: 1 });
	const row = await ctx.db
		.selectFrom("review_item")
		.selectAll()
		.where("status", "=", "open")
		.executeTakeFirstOrThrow();
	expect(row.kind).toBe("google_update");
	const { etag, hash, received } = reviewPayload(row, "google_update");
	await answerReviewItem(
		ctx,
		row.id,
		{ action: "google_update", decision: "take_google", etag, hash },
		"owner",
	);
	return received;
}

it("sends a shared work email move once after taking a sibling deletion", async () => {
	const { ctx, connect, control } = fixture();
	await connect();
	const name = "people/lark";
	const home = { type: "home", value: "home@example.test" };
	const work = { type: "work", value: "lark@example.test" };
	const organizations = [{ name: "Quill" }, { name: "Fable" }];
	const phoneNumbers = [{ type: "workFax", value: "+1 202 555 0143,42" }];
	control.google.edit(name, {
		names: [{ givenName: "Lark" }],
		organizations,
		emailAddresses: [home, work],
		phoneNumbers,
		memberships,
	});
	const { previewId, contacts } = await preview();
	expect(contacts[0]?.sharedWork).toBe(true);
	const report = await apply(previewId, [create(1)]);
	const saved = await getPerson(ctx.db, report.created[0]?.personId ?? "");
	const [removed, kept] = saved.contacts;
	expect.assert(removed && kept);
	control.google.edit(name, { emailAddresses: [work] });
	expect(await takeUpdate()).toMatchObject({
		before: { emails: { removed: [home] } },
		manual: [],
		destinations: [],
	});
	const baseline = (await links())[0]?.baseline_json;
	expect(baseline).not.toContain(home.value);
	expect(baseline).not.toContain(removed.id);
	expect(readBaseline(baseline).emailAddresses).not.toHaveProperty("resend");
	expect.soft(readBaseline(baseline).emailAddresses).toMatchObject({
		contactIds: [kept.id],
		sharedWorkIds: [kept.id],
		carried: { 0: work },
		mine: [{ type: "公司", value: work.value }],
	});
	await moveFirstToSecondRole();
	expect.soft(await send()).toMatchObject({ updated: 1, conflicts: 0 });
	const sent = control.google.contacts.get(name);
	expect(sent).toMatchObject({
		emailAddresses: [{ ...work, type: "公司" }],
		organizations,
		phoneNumbers,
		memberships,
	});
	expect(JSON.stringify(sent)).not.toContain(home.value);
	await compareUnchanged();
	expect(await send()).toMatchObject({ unchanged: 1, updated: 0, conflicts: 0 });
	expect(updates()).toHaveLength(1);
});

async function mergeBeforeSend(
	contacts: ReturnType<typeof contact>[],
	fields: Record<string, unknown>,
	identities: ReturnType<typeof identity>[] = [],
) {
	const { ctx, connect, control } = fixture();
	await connect();
	const edit = person({ latin: "Wren" }, { contacts, identities });
	const { id } = await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
	const name = "people/wren";
	control.google.edit(name, {
		names: [{ givenName: "Wren" }],
		organizations: [{ name: "Fable" }, { name: "Quill" }],
		memberships,
		...fields,
	});
	const { previewId } = await preview();
	const report = await apply(previewId, [{ position: 1, action: "merge", personId: id }]);
	expect(report.merged).toMatchObject([{ personId: id }]);
	expect(await links()).toMatchObject([{ person_id: id, resource_name: name }]);
	return { name, saved: await getPerson(ctx.db, id) };
}

async function checkMergeSend(name: string, expected: Record<string, unknown>, write = true) {
	expect(writes()).toHaveLength(0);
	expect(await send()).toMatchObject({ updated: write ? 1 : 0, conflicts: 0, created: 0 });
	expect(fixture().control.google.contacts.get(name)).toMatchObject(expected);
	expect(writes().map((r) => r.path)).toEqual(write ? ["/v1/people:batchUpdateContacts"] : []);
	await compareUnchanged();
	expect(await send()).toMatchObject({ unchanged: 1, updated: 0, conflicts: 0, created: 0 });
	expect(writes()).toHaveLength(write ? 1 : 0);
}

const sitePair = {
	roleType: "Team",
	kind: "website",
	key: "urls",
	review: "websites",
	local: "https://example.test/#/team",
	remote: "https://example.test/#/profile",
} as const;
const emailPair = {
	roleType: "Team",
	kind: "email",
	key: "emailAddresses",
	review: "emails",
	local: "same@example.test",
	remote: "same@example.test",
} as const;
it.each([
	{ ...sitePair, relabel: null },
	{ ...sitePair, relabel: "home" },
	{ ...emailPair, relabel: null },
	// The raw Google type can exactly match the role, while the imported
	// personal row uses a translated label. The recorded owner still wins.
	{ ...emailPair, roleType: "home", relabel: null },
	{ ...emailPair, relabel: "Team" },
	{ ...emailPair, local: "Wren@example.test", remote: "wren@example.test", relabel: null },
	{
		kind: "phone",
		roleType: "Team",
		key: "phoneNumbers",
		review: "phones",
		local: "+12025550141",
		remote: "+1 202 555 0141",
		relabel: null,
	},
] as const)(
	"takes the imported $kind deletion without removing a similar role detail ($local, $roleType, relabel $relabel)",
	async ({ kind, key, review, local, remote, roleType, relabel }) => {
		const { ctx, control } = fixture();
		let imported = { type: !relabel && local === remote ? roleType : "Profile", value: remote };
		const role = identity({ latin: "Fable" }, [], {
			isPrimary: true,
			contacts: [contact(kind, local, { label: roleType })],
		});
		const { name, saved } = await mergeBeforeSend(
			[],
			{ organizations: [{ name: "Fable" }], [key]: [imported] },
			[role],
		);
		const kept = saved.identities[0]?.contacts[0];
		const removed = saved.contacts[0];
		expect.assert(kept && removed);
		const before = readBaseline((await links())[0]?.baseline_json);
		expect(before[key]).toMatchObject({
			contactIds: [kept.id, removed.id],
			carried: { 1: imported },
		});
		if (relabel) {
			imported = { ...imported, type: relabel };
			control.google.edit(name, { [key]: [imported] });
			expect(await takeUpdate()).toMatchObject({ manual: [] });
			const relabeled = await getPerson(ctx.db, saved.id);
			expect(relabeled.contacts).toMatchObject([
				{ id: removed.id, label: relabel === "home" ? "住家" : relabel },
			]);
			expect(relabeled.identities[0]?.contacts).toEqual([kept]);
			expect(readBaseline((await links())[0]?.baseline_json)[key]).toMatchObject({
				contactIds: [kept.id, removed.id],
				carried: { 1: imported },
			});
		}
		control.google.edit(name, { [key]: [] });
		expect(await takeUpdate()).toMatchObject({
			before: { [review]: { removed: [imported] } },
			manual: [],
		});
		const after = await getPerson(ctx.db, saved.id);
		expect.soft(after.contacts).toEqual([]);
		expect.soft(after.identities[0]?.contacts).toEqual([kept]);
		const json = (await links())[0]?.baseline_json;
		expect.soft(json).not.toContain(removed.id);
		expect.soft(readBaseline(json)[key]).toMatchObject({ contactIds: [kept.id], resend: [] });
		await checkMergeSend(name, { [key]: [{ type: roleType, value: local }] });
	},
);

it.each(["unchanged", "move work", "delete local", "correct local"])(
	"respects pending merge emails after taking a sibling deletion (%s)",
	async (action) => {
		const { ctx, control } = fixture();
		const local = { type: "Desk", value: "desk@example.test" };
		const work = { type: "work", value: "wren@example.test" };
		const removed = { type: "work", value: "gone@example.test" };
		const { name, saved } = await mergeBeforeSend(
			[contact("email", local.value, { label: local.type })],
			{ emailAddresses: [removed, work] },
		);
		const [desk, gone, kept] = saved.contacts;
		expect.assert(desk && gone && kept);
		control.google.edit(name, { emailAddresses: [work] });
		expect(await takeUpdate()).toMatchObject({
			before: { emails: { removed: [removed] } },
			manual: [],
			destinations: [],
		});
		expect((await getPerson(ctx.db, saved.id)).contacts.map((c) => c.id)).toEqual([
			desk.id,
			kept.id,
		]);
		const json = (await links())[0]?.baseline_json;
		expect(json).not.toContain(removed.value);
		expect(json).not.toContain(gone.id);
		const converted = { ...work, type: "公司" };
		expect(readBaseline(json).emailAddresses).toMatchObject({
			contactIds: [desk.id, kept.id],
			sharedWorkIds: [kept.id],
			carried: { 1: work },
			mine: [local, converted],
			resend: [converted],
		});
		const corrected = { ...local, value: "corrected@example.test" };
		if (action !== "unchanged") {
			await editImported((edit) => {
				const [pending, shared] = edit.contacts;
				const role = edit.identities[1];
				expect.assert(pending && shared && role);
				if (action === "move work") {
					edit.contacts = [pending];
					role.contacts.push(shared);
				} else if (action === "delete local") edit.contacts = [shared];
				else pending.value = corrected.value;
			});
		}
		const deleted = action === "delete local";
		const expected = [action === "move work" ? converted : work];
		if (!deleted) expected.push(action === "correct local" ? corrected : local);
		await checkMergeSend(name, { emailAddresses: expected }, !deleted);
	},
);

it.each(["wren", "Wren", "WREN"])(
	"respects pending merge spelling after a sibling deletion (Google has %s)",
	async (spelling) => {
		const local = { type: "Desk", value: "Wren@example.test" };
		const original = { ...local, value: "wren@example.test" };
		const removed = { type: "work", value: "gone@example.test" };
		const { name } = await mergeBeforeSend([contact("email", local.value, { label: local.type })], {
			emailAddresses: [original, removed],
		});
		const incoming = { ...local, value: `${spelling}@example.test` };
		fixture().control.google.edit(name, { emailAddresses: [incoming] });
		expect(await takeUpdate()).toMatchObject({ manual: [] });
		const pending = incoming.value === original.value;
		const field = readBaseline((await links())[0]?.baseline_json).emailAddresses;
		if (pending) expect(field).toMatchObject({ resend: [original] });
		else expect(field).not.toHaveProperty("resend");
		await checkMergeSend(name, { emailAddresses: [pending ? local : incoming] }, pending);
	},
);

it.each([
	{ type: "Studio", label: "Studio", action: "send" },
	{ type: "home", label: "住家", action: "send" },
	{ type: "home", label: "住家", action: "take again" },
	{ type: "home", label: "住家", action: "relabel locally" },
])(
	"keeps pending merge spelling after taking a $type relabel and a sibling deletion ($action)",
	async ({ type, label, action }) => {
		const { ctx, control } = fixture();
		const local = { type: "Desk", value: "Wren@example.test" };
		const original = { ...local, value: "wren@example.test" };
		const removed = { type: "work", value: "gone@example.test" };
		const more = action === "take again" ? [{ type: "work", value: "also-gone@example.test" }] : [];
		const { name, saved } = await mergeBeforeSend(
			[contact("email", local.value, { label: local.type })],
			{ emailAddresses: [original, removed, ...more] },
		);
		control.google.edit(name, { emailAddresses: [{ ...original, type }, ...more] });
		expect(await takeUpdate()).toMatchObject({ manual: [] });
		if (more.length) {
			control.google.edit(name, { emailAddresses: [{ ...original, type }] });
			expect(await takeUpdate()).toMatchObject({ manual: [] });
		}
		expect((await getPerson(ctx.db, saved.id)).contacts).toMatchObject([
			{ label, value: local.value },
		]);
		if (action === "relabel locally")
			await editImported((edit) => {
				const [point] = edit.contacts;
				expect.assert(point);
				point.label = "Personal";
			});
		await checkMergeSend(name, {
			emailAddresses: [{ ...local, type: action === "relabel locally" ? "Personal" : type }],
		});
	},
);

it("matches one agreed occurrence when two pending merge emails look identical", async () => {
	const desk = { type: "Desk", value: "desk@example.test" };
	const removed = { type: "work", value: "gone@example.test" };
	const point = contact("email", desk.value, { label: desk.type });
	const { name } = await mergeBeforeSend([point, { ...point }], {
		emailAddresses: [desk, removed],
	});
	fixture().control.google.edit(name, { emailAddresses: [desk] });
	expect(await takeUpdate()).toMatchObject({ manual: [] });
	expect(readBaseline((await links())[0]?.baseline_json).emailAddresses).toMatchObject({
		mine: [desk, desk],
		resend: [desk],
	});
	await editImported((edit) => {
		edit.contacts.pop();
	});
	await checkMergeSend(name, { emailAddresses: [desk] }, false);
});

it("sends a pending merge phone once after taking a deletion and a Google reorder", async () => {
	const { control } = fixture();
	const local = { type: "Desk", value: "+12025550140" };
	const removed = { type: "home", value: "+1 202 555 0141" };
	const fax = { type: "workFax", value: "+1 202 555 0142,42" };
	const mobile = { type: "workMobile", value: "+1 202 555 0143" };
	const { name, saved } = await mergeBeforeSend(
		[contact("phone", local.value, { label: local.type })],
		{ phoneNumbers: [fax, removed, mobile] },
	);
	const [desk, faxPoint, gone, cell] = saved.contacts;
	expect.assert(desk && faxPoint && gone && cell);
	const added = { type: "work", value: "+1 202 555 0144" };
	control.google.edit(name, { phoneNumbers: [mobile, fax, added] });
	expect(await takeUpdate()).toMatchObject({
		before: { phones: { removed: [removed] } },
		manual: [],
	});
	const json = (await links())[0]?.baseline_json;
	expect(json).not.toContain(gone.id);
	expect(json).not.toContain(removed.value);
	expect(readBaseline(json).phoneNumbers).toMatchObject({
		contactIds: [expect.any(String), desk.id, faxPoint.id, cell.id],
		sharedWorkIds: [faxPoint.id, cell.id],
		carried: { 2: fax, 3: mobile },
	});
	await checkMergeSend(name, { phoneNumbers: [mobile, fax, added, local] });
});

it("keeps untouched phone types in Google order after taking a work addition and relabel", async () => {
	const { ctx, connect, control } = fixture();
	await connect();
	await writeSetting(ctx.db, ctx.now().toISOString(), "preferences", {
		...(await readSetting(ctx.db, "preferences")),
		language: "en",
	});
	const name = "people/finch";
	const fax = { type: "workFax", value: "+1 202 555 0143,42" };
	const other = { type: "workMobile", value: "+1 202 555 0144" };
	const custom = { type: "Studio", value: "+1 202 555 0145" };
	const replaced = { type: "work", value: "+1 202 555 0146" };
	const removed = { type: "work", value: "+1 202 555 0147" };
	control.google.edit(name, {
		names: [{ givenName: "Finch" }],
		organizations: [{ name: "Quill" }, { name: "Fable" }],
		phoneNumbers: [fax, other, custom, replaced, removed],
		memberships,
	});
	const report = await apply((await preview()).previewId, [create(1)]);
	const id = report.created[0]?.personId ?? "";
	const [faxPoint, mobile, studio, relabeled, gone] = (await getPerson(ctx.db, id)).contacts;
	expect.assert(faxPoint && mobile && studio && relabeled && gone);
	const added = { type: "work", value: "+1 202 555 0148" };
	const home = { ...replaced, type: "home" };
	control.google.edit(name, {
		phoneNumbers: [custom, home, other, fax, added],
		addresses: [{ streetAddress: "4 Finch Lane" }],
	});
	expect(await takeUpdate()).toMatchObject({
		manual: ["addresses"],
		destinations: [{ role: "Quill", value: added.value }],
	});
	const taken = await getPerson(ctx.db, id);
	expect(taken.contacts).toMatchObject([
		{ id: faxPoint.id, label: "Work fax", extension: "42" },
		{ id: mobile.id, label: "Work mobile" },
		{ id: studio.id, label: "Studio" },
		{ id: relabeled.id, label: "Home" },
	]);
	const json = (await links())[0]?.baseline_json;
	expect(json).not.toContain(removed.value);
	expect(json).not.toContain(gone.id);
	const phones = readAgreement("phoneNumbers", readBaseline(json).phoneNumbers);
	expect(phones?.sharedWorkIds).toEqual([faxPoint.id, mobile.id]);
	expect(phones?.carried).toEqual({ 1: fax, 2: other, 3: custom });
	await moveFirstToSecondRole();
	expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
	expect(control.google.contacts.get(name)?.phoneNumbers).toEqual([
		custom,
		home,
		other,
		{ type: "Work fax", value: "+12025550143,42" },
		added,
	]);
	await compareUnchanged();
	expect(await send()).toMatchObject({ unchanged: 1, updated: 0, conflicts: 0 });
	expect(updates()).toHaveLength(1);
});

it("tracks each shared work email across a merge and two separate moves", async () => {
	const { ctx, connect, control } = fixture();
	await connect();
	await writeSetting(ctx.db, ctx.now().toISOString(), "preferences", {
		...(await readSetting(ctx.db, "preferences")),
		language: "en",
	});
	const local = contact("email", "desk@example.test");
	const edit = person({ latin: "Reed" }, { contacts: [local] });
	const { id } = await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
	const name = "people/reed";
	const email = { type: "work", value: "reed@example.test" };
	const second = { type: "work", value: "other@example.test" };
	control.google.edit(name, {
		names: [{ givenName: "Reed" }],
		organizations: [{ name: "Fable" }, { name: "Quill" }],
		emailAddresses: [email, second],
		memberships,
	});
	const { previewId } = await preview();
	const report = await apply(previewId, [{ position: 1, action: "merge", personId: id }]);
	expect(report.merged).toMatchObject([{ personId: id }]);
	async function move(value: string, index: number) {
		await editImported((person) => {
			const point = person.contacts.find((c) => c.value === value);
			const role = person.identities[index];
			expect.assert(point && role);
			person.contacts = person.contacts.filter((c) => c !== point);
			role.contacts.push(point);
		});
		expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
	}
	await move(email.value, 0);
	const added = { type: "Home", value: local.value };
	expect(control.google.contacts.get(name)?.emailAddresses).toEqual([
		{ ...email, type: "Work" },
		second,
		added,
	]);
	await move(second.value, 1);
	expect(control.google.contacts.get(name)?.emailAddresses).toEqual([
		{ ...email, type: "Work" },
		{ ...second, type: "Work" },
		added,
	]);
	await compareUnchanged();
	expect(await send()).toMatchObject({ unchanged: 1 });
	expect(updates()).toHaveLength(2);
});

it.each([{ name: "Fable" }, {}])(
	"rejects a stored first-role guess with a second Google organization %j before saving any selected contact",
	async (second) => {
		const { ctx, connect, control } = fixture();
		await connect();
		control.google.edit("people/leaf", { names: [{ givenName: "Leaf" }] });
		control.google.edit("people/sage", {
			names: [{ givenName: "Sage" }],
			organizations: [{ name: "Quill" }, second],
			emailAddresses: [{ type: "work", value: "sage@example.test" }],
		});
		const { previewId } = await preview();
		const row = (await stored()).find((r) => r.position === 2);
		expect.assert(row);
		// Recreate the persisted draft an earlier version would apply.
		const old = JSON.parse(row.contact_json);
		old.draft.identities[0].contacts = old.draft.sharedContacts;
		old.draft.sharedContacts = [];
		old.sources.emailAddresses = [{ row: 0, work: true, index: 0 }];
		delete old.sharedWork;
		await ctx.db
			.updateTable("google_import")
			.set({ contact_json: JSON.stringify(old) })
			.where("position", "=", 2)
			.execute();
		const requests = control.requests.length;
		const { id } = await queueGoogleImport(ctx, { previewId, decisions: [create(1), create(2)] });
		await googleWorker(ctx).idle();
		// When both roles survived in the draft, no Google call was needed.
		if ("name" in second) expect(control.requests).toHaveLength(requests);
		expect(await result(id)).toMatchObject({ status: "failed", reason: "google_import_stale" });
		expect(await links()).toHaveLength(0);
	},
);

it("skips a new Google organization added after preview without blocking the other rows", async () => {
	const { connect, control } = fixture();
	await connect();
	control.google.edit("people/leaf", { names: [{ givenName: "Leaf" }] });
	control.google.edit("people/sage", {
		names: [{ givenName: "Sage" }],
		organizations: [{ name: "Quill" }],
		emailAddresses: [{ type: "work", value: "sage@example.test" }],
	});
	const { previewId } = await preview();
	control.google.edit("people/sage", { organizations: [{ name: "Quill" }, { name: "Fable" }] });
	expect(await apply(previewId, [create(1), create(2)])).toMatchObject({
		created: [{ position: 1 }],
		skipped: [2],
		notices: [{ position: 2, reason: "google_changed" }],
	});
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
	await compareUnchanged();
	const untouched = google.contacts.get(exact.resourceName);
	expect(await send()).toMatchObject({ created: 0, updated: 1, unchanged: 1, conflicts: 0 });
	expect(google.contacts.get(exact.resourceName)).toEqual(untouched);
	expect(google.contacts.get(merge.resourceName)).toMatchObject({
		names: [{ givenName: "Pine", familyName: "Reed" }],
		emailAddresses: [{ type: "Home", value: "reed@example.test" }],
		biographies: [{ value: expect.stringContaining("Before") }],
	});
	expect(control.requests.filter((r) => r.path.endsWith(":batchUpdateContacts"))).toHaveLength(1);
	expect(await send()).toMatchObject({ updated: 0 });
	await compareUnchanged();
});

it("skips changed, missing and meanwhile linked resources and imports the remaining row", async () => {
	const { ctx, connect, control } = fixture();
	const { google } = control;
	await connect();
	for (const name of ["Changed", "Missing", "Claimed", "Available"])
		google.edit(`people/${name}`, { names: [{ familyName: name }] });
	const { previewId } = await preview();
	google.edit("people/Changed", { nicknames: [{ value: "New" }] });
	google.deleteContact("people/Missing");
	await savePerson(ctx, null, { edit: person({ latin: "Other" }), baseUpdatedAt: null }, "owner");
	await send();
	control.enqueue({}, {}, { hold: "claim" });
	const applying = apply(previewId, [1, 2, 3, 4].map(create));
	await held(control, "claim");
	expect(control.requests.at(-1)?.path).toBe("/v1/people:batchGet");
	await ctx.db.updateTable("google_link").set({ resource_name: "people/Claimed" }).execute();
	control.release("claim");
	const report = await applying;
	expect(report).toMatchObject({
		created: [{ position: 4 }],
		merged: [],
		skipped: [1, 2, 3],
		notices: [
			{ reason: "google_changed" },
			{ reason: "google_changed" },
			{ reason: "resource_linked" },
		],
	});
	expect(await ctx.db.selectFrom("person").select("id").execute()).toHaveLength(2);
});

it.each(["active", "stopped"])(
	"merges only when chosen and preserves the %s person link",
	async (state) => {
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
		if (state === "stopped")
			await ctx.db.updateTable("google_link").set({ deleted_in_google: 1 }).execute();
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
			notices: [{ position: 1, reason: state === "stopped" ? "person_stopped" : "person_linked" }],
		});
		expect(await links()).toEqual(before);
		expect((await getPerson(ctx.db, original.id)).note).toContain("Extra note");
		expect((await googleStatus(ctx)).unlinkedRead?.unlinked).toBe(1);
	},
);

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

const missingOrganizationId = "019b0000-0000-7000-8000-000000000003";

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
		{ position: 2, action: "new", organizationIds: [missingOrganizationId] },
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
	await compareUnchanged();
	expect(await send()).toMatchObject({ unchanged: 1, updated: 0, created: 0 });
	expect(control.requests.some((r) => r.path.endsWith(":batchUpdateContacts"))).toBe(false);
});

it("distinguishes a new local email from an imported email deleted on both sides", async () => {
	const {
		ctx,
		connect,
		control: { google },
	} = fixture();
	await connect();
	const name = "people/fern";
	google.edit(name, {
		names: [{ familyName: "Fern" }],
		emailAddresses: [{ type: "home", value: "old@example.test" }],
		memberships,
	});
	await apply((await preview()).previewId, [create(1)]);
	google.edit(name, { emailAddresses: [] });
	await editImported((edit) => {
		edit.contacts = [contact("email", "new@example.test", { label: "Desk" })];
	});
	expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
	expect(updates()).toHaveLength(1);
	expect(google.contacts.get(name)?.emailAddresses).toEqual([
		{ type: "Desk", value: "new@example.test" },
	]);
	expect((await googleStatus(ctx)).conflicts).toBe(0);
});

it("leaves a bilingual organization in Google's original order on the first send", async () => {
	const {
		ctx,
		connect,
		control: { google },
	} = fixture();
	await connect();
	const organizations = [
		{
			name: "Grove 林苑",
			department: "Design 設計部",
			title: "Director 主任",
			startDate: { year: 2020 },
		},
		{ name: "Kite", title: "Mentor" },
	];
	const name = "people/grove";
	google.edit(name, { names: [{ familyName: "Fern" }], organizations, memberships });
	await apply((await preview()).previewId, [create(1)]);
	expect(readBaseline((await links())[0]?.baseline_json).organizations).toMatchObject({
		mine: [{ name: "林苑 Grove", department: "設計部 Design", title: "主任 Director" }],
	});
	const first = await send();
	expect(updates()).toHaveLength(0);
	expect(first).toMatchObject({ unchanged: 1, conflicts: 0 });
	expect(google.contacts.get(name)?.organizations).toEqual(organizations);
	expect((await googleStatus(ctx)).conflicts).toBe(0);
});

it("the first send after importing a structured Google address leaves that address untouched", async () => {
	const {
		connect,
		control: { google },
	} = fixture();
	await connect();
	const address = {
		type: "home",
		formattedValue: "4 Fern Lane\nSpringfield, IL 62701",
		streetAddress: "4 Fern Lane",
		city: "Springfield",
		region: "IL",
		postalCode: "62701",
		country: "United States",
		countryCode: "US",
		poBox: "42",
		extendedAddress: "Suite A",
	};
	const { person: source } = google.edit("people/fern", {
		names: [{ givenName: "Aster", familyName: "Frost" }],
		addresses: [address, { type: "Studio", formattedValue: "8 West Walk" }],
		memberships,
	});
	const { previewId } = await preview();
	const report = await apply(previewId, [{ position: 1, action: "new" }]);
	expect(report.created).toHaveLength(1);
	// Nothing was edited locally, so the next send has nothing to write.
	await unchangedSends();
	expect(google.contacts.get(source.resourceName)?.addresses).toEqual([
		address,
		{ type: "Studio", formattedValue: "8 West Walk" },
	]);
	await editImported((edit) => {
		const first = edit.contacts[0];
		if (first) first.label = "Office";
	});
	expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
	expect(google.contacts.get(source.resourceName)?.addresses).toEqual([
		{
			type: "Office",
			formattedValue: address.formattedValue,
			streetAddress: address.formattedValue,
		},
		{ type: "Studio", formattedValue: "8 West Walk" },
	]);
});

it("the first send after importing standard Google types and a national phone writes nothing", async () => {
	const {
		connect,
		control: { google },
	} = fixture();
	await connect();
	const emails = [
		{ type: "home", value: "brook@example.test" },
		{ type: "Desk", value: "desk@example.test" },
	];
	const phones = [
		{ type: "mobile", value: "0912 345 678" },
		{ type: "Dispatch", value: "02 2345 6789 ext. 123" },
	];
	const urls = [
		{ type: "work", value: "https://example.test" },
		{ type: "Portfolio", value: "https://example.test/work" },
	];
	const { person: source } = google.edit("people/brook", {
		names: [{ givenName: "Brook", familyName: "Vale" }],
		emailAddresses: emails,
		phoneNumbers: phones,
		urls,
	});
	const { previewId } = await preview();
	const report = await apply(previewId, [{ position: 1, action: "new" }]);
	expect(report.created).toHaveLength(1);
	await unchangedSends();
	const after = google.contacts.get(source.resourceName);
	expect({ emails: after?.emailAddresses, phones: after?.phoneNumbers, urls: after?.urls }).toEqual(
		{
			emails,
			phones,
			urls,
		},
	);
});

it("the first send after importing structured Google names writes nothing", async () => {
	const {
		connect,
		control: { google },
	} = fixture();
	await connect();
	const names = [
		[{ familyName: "林", givenName: "安" }],
		[
			{
				familyName: "Frost",
				givenName: "Iris",
				middleName: "Q",
				honorificPrefix: "Dr.",
				honorificSuffix: "Jr.",
			},
		],
		[
			{
				familyName: "林 Lin",
				givenName: "安 Faye",
				phoneticFamilyName: "リン",
				phoneticGivenName: "アン",
			},
		],
	];
	const sources = names.map(
		(rows, i) => google.edit(`people/name${i}`, { names: rows, memberships }).person,
	);
	const { previewId } = await preview();
	const report = await apply(previewId, [1, 2, 3].map(create));
	expect(report.created).toHaveLength(3);
	await unchangedSends(3);
	expect(sources.map((source) => google.contacts.get(source.resourceName)?.names)).toEqual(names);
});

it("the first send after importing a birthday and a second organization leaves the Google note alone", async () => {
	const {
		connect,
		control: { google },
	} = fixture();
	await connect();
	const biographies = [{ value: "Met at the spring fair" }];
	const { person: source } = google.edit("people/iris", {
		names: [{ givenName: "Iris", familyName: "Frost" }],
		organizations: [
			{ name: "Fable", title: "Artist" },
			{ name: "Kite", title: "Mentor" },
		],
		biographies,
		birthdays: [{ date: { year: 1990, month: 3, day: 2 } }],
		memberships,
	});
	const { previewId } = await preview();
	const report = await apply(previewId, [{ position: 1, action: "new" }]);
	expect(report.created).toHaveLength(1);
	await unchangedSends();
	const original = google.contacts.get(source.resourceName);
	expect(original?.biographies).toEqual(biographies);
	const saved = await getPerson(fixture().ctx.db, report.created[0]?.personId ?? "");
	expect(saved.note).toBe("Met at the spring fair\n生日: 1990-03-02");
	await editImported((edit) => {
		edit.note += "\nEdited here";
	});
	expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
	const edited = google.contacts.get(source.resourceName);
	expect(edited?.biographies).toMatchObject([
		expect.objectContaining({ value: expect.stringContaining("Edited here") }),
	]);
	expect(edited?.birthdays).toEqual(original?.birthdays);
	expect(edited?.organizations).toEqual(original?.organizations);
});

it("after Google forgets the account and another account connects, status does not offer the old account's preview", async () => {
	const { ctx, client, connect, control } = fixture();
	await connect();
	control.google.edit("people/old", { names: [{ givenName: "Cedar", familyName: "Moss" }] });
	const { previewId } = await preview();
	expect((await googleStatus(ctx)).importPreview?.count).toBe(1);
	// Google rejects the stored refresh token during the next Google job.
	control.enqueue({ status: 400 });
	const { id } = await queueGoogleImport(ctx, null);
	await googleWorker(ctx).idle();
	expect((await getJob(ctx.db, id)).status).toBe("failed");
	expect(await googleStatus(ctx)).toMatchObject({ connected: false, reconnect: true });
	expect((await googleStatus(ctx)).importPreview).toBeUndefined();
	expect(await stored()).toEqual([]);
	control.google.email = "second-owner@example.test";
	await connect();
	const status = await googleStatus(ctx);
	expect(status).toMatchObject({ email: "second-owner@example.test", accountMismatch: false });
	await expect(queueGoogleImport(ctx, { previewId, decisions: [create(1)] })).rejects.toMatchObject(
		{ details: { reason: "google_import_stale" } },
	);
	expect((await client.request(`${root}/preview`)).status).toBe(409);
	expect(status.importPreview).toBeUndefined();
});

it("permanently deleting a person removes them from a stored Google import preview", async () => {
	const {
		ctx,
		client,
		connect,
		control: { google },
	} = fixture();
	await connect();
	const erased = await savePerson(
		ctx,
		null,
		{
			edit: person(
				{ latin: "Juniper Ash" },
				{
					contacts: [contact("email", "juniper@example.test")],
					identities: [
						identity({ latin: "Hidden Orchard" }, [{ latin: "Keeper" }], { isPrimary: true }),
					],
				},
			),
			baseUpdatedAt: null,
		},
		"owner",
	);
	google.edit("people/twin", {
		names: [{ givenName: "J.", familyName: "Ash" }],
		emailAddresses: [{ type: "Home", value: "juniper@example.test" }],
		memberships,
	});
	const { contacts } = await preview();
	expect(contacts[0]?.candidates).toMatchObject([{ personId: erased.id }]);
	expect(JSON.parse((await stored())[0]?.summary_json ?? "{}").candidates).toEqual([
		{ personId: erased.id, reasons: ["email"] },
	]);
	await deletePerson(ctx, erased.id, { deleteCards: true }, "owner");
	const after = await (await client.request(`${root}/preview`)).text();
	expect(after).not.toContain(erased.id);
	expect(after).not.toContain("Hidden Orchard");
	expect(JSON.stringify(await stored())).not.toContain("Hidden Orchard");
});

it("joins nonempty Google biographies without blank lines", async () => {
	const { ctx, connect, control } = fixture();
	await connect();
	control.google.edit("people/lines", {
		names: [{ familyName: "Grove" }],
		biographies: [{ value: "First" }, { value: "" }, { value: "Last" }],
	});
	const { previewId } = await preview();
	const report = await apply(previewId, [create(1)]);
	expect((await getPerson(ctx.db, report.created[0]?.personId ?? "")).note).toBe("First\nLast");
	await unchangedSends();
});

it("sends only an edited imported phone and receives only a later Google email change into Review", async () => {
	const {
		ctx,
		connect,
		control: { google },
	} = fixture();
	await connect();
	const name = "people/pine";
	const original = {
		names: [{ familyName: "林", givenName: "安" }],
		emailAddresses: [{ type: "home", value: "pine@example.test" }],
		addresses: [
			{ type: "work", streetAddress: "4 Fern Lane", city: "Springfield", postalCode: "62701" },
		],
		organizations: [
			{ name: "Fable", title: "Artist" },
			{ name: "Kite", title: "Mentor" },
		],
		birthdays: [{ date: { month: 10, day: 7 } }],
		biographies: [{ value: "Introduced at lunch" }],
		memberships,
	};
	const work = { type: "work", value: "02 2345 6789 ext. 123" };
	google.edit(name, {
		...original,
		phoneNumbers: [{ type: "mobile", value: "0912 345 678" }, work],
	});
	await apply((await preview()).previewId, [create(1)]);
	expect(readBaseline((await links())[0]?.baseline_json).phoneNumbers).toMatchObject({
		carried: { 0: { type: "mobile", value: "0912 345 678" }, 1: work },
	});
	await editImported((edit) => {
		const point = edit.contacts.find((c) => c.kind === "mobile");
		if (point) point.value = "0912 345 679";
	});
	expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
	expect(updates()).toHaveLength(1);
	expect(google.contacts.get(name)).toMatchObject({
		...original,
		phoneNumbers: [work, { type: "手機", value: "+886912345679" }],
	});
	google.edit(name, { emailAddresses: [{ type: "home", value: "pine2@example.test" }] });
	expect(await receive()).toMatchObject({ changed: 1 });
	const row = await ctx.db
		.selectFrom("review_item")
		.selectAll()
		.where("status", "=", "open")
		.executeTakeFirstOrThrow();
	expect(row.kind).toBe("google_update");
	const payload = reviewPayload(row, "google_update");
	expect(Object.keys(payload.google)).toEqual(["emails"]);
	expect(payload.google.emails?.added).toEqual([{ type: "home", value: "pine2@example.test" }]);
});

it("omits already stored Google biography lines and sends the merged note once", async () => {
	const {
		ctx,
		connect,
		control: { google },
	} = fixture();
	await connect();
	const original = await savePerson(
		ctx,
		null,
		{
			baseUpdatedAt: null,
			edit: person(
				{ latin: "Kite Tester" },
				{ contacts: [contact("email", "kite@example.test")], note: "Keep\nShared" },
			),
		},
		"owner",
	);
	google.edit("people/kite", {
		names: [{ givenName: "Kite", familyName: "Tester" }],
		emailAddresses: [{ type: "home", value: "kite@example.test" }],
		biographies: [{ value: " Shared \nClouds" }],
		memberships,
	});
	await apply((await preview()).previewId, [
		{ position: 1, action: "merge", personId: original.id },
	]);
	const note = (await getPerson(ctx.db, original.id)).note;
	expect(note).toMatch(/^Keep\nShared\n— .+ —\nClouds$/);
	await send();
	expect(google.contacts.get("people/kite")?.biographies).toMatchObject([{ value: note }]);
	expect(await send()).toMatchObject({ updated: 0, unchanged: 1 });
});

it("sends a kept local name, extra phone and merged note without rewriting the imported sibling", async () => {
	const {
		ctx,
		connect,
		control: { google },
	} = fixture();
	await connect();
	const original = await savePerson(
		ctx,
		null,
		{
			edit: person(
				{ latin: "Local Reed" },
				{
					contacts: [contact("phone", "02 2345 6789"), contact("email", "match@example.test")],
					note: "Local note",
				},
			),
			baseUpdatedAt: null,
		},
		"owner",
	);
	const mobile = { type: "mobile", value: "0912 345 678" };
	const email = { type: "home", value: "match@example.test" };
	google.edit("people/merge", {
		names: [{ givenName: "Remote", familyName: "Reed" }],
		phoneNumbers: [mobile],
		emailAddresses: [email],
		biographies: [{ value: "Remote note" }],
		memberships,
	});
	const { previewId } = await preview();
	await apply(previewId, [{ position: 1, action: "merge", personId: original.id }]);
	await compareUnchanged();
	expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
	expect(google.contacts.get("people/merge")).toMatchObject({
		names: [{ givenName: "Local Reed", familyName: "" }],
		phoneNumbers: [mobile, { value: "+886223456789" }],
		emailAddresses: [email],
		biographies: [{ value: expect.stringContaining("Local note") }],
		memberships,
	});
	expect(await send()).toMatchObject({ updated: 0, unchanged: 1 });
});

it("carries a structured home address past a local work address on the first send", async () => {
	const {
		ctx,
		connect,
		control: { google },
	} = fixture();
	await connect();
	const work = "10 Kite Lane";
	const role = identity({ latin: "Kite" }, [], {
		isPrimary: true,
		contacts: [contact("address", "", { valueLatin: work })],
	});
	const local = await savePerson(
		ctx,
		null,
		{
			edit: person({ latin: "Pine Reed" }, { identities: [role] }),
			baseUpdatedAt: null,
		},
		"owner",
	);
	const name = "people/reed";
	const home = { type: "home", streetAddress: "4 Fern Lane", city: "Springfield" };
	google.edit(name, {
		names: [{ givenName: "Pine", familyName: "Reed" }],
		organizations: [{ name: "Kite" }],
		addresses: [home],
		memberships,
	});
	await apply((await preview()).previewId, [{ position: 1, action: "merge", personId: local.id }]);
	const addresses = async () => readBaseline((await links())[0]?.baseline_json).addresses;
	const carried = { 1: { type: home.type, streetAddress: home.streetAddress, formattedValue: "" } };
	// Work exports first. Only the home address has a Google row, and its
	// local rendering includes the city, so a street-only lookup cannot recover it.
	expect(await addresses()).toMatchObject({
		mine: [{ formattedValue: work }, { formattedValue: "4 Fern Lane, Springfield" }],
		resend: [{ formattedValue: "4 Fern Lane, Springfield" }],
		carried,
	});
	expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
	expect(updates()).toHaveLength(1);
	expect(google.contacts.get(name)?.addresses).toEqual([
		home,
		{ type: "Work", formattedValue: work, streetAddress: work },
	]);
	expect(await addresses()).toMatchObject({ carried });
	expect((await googleStatus(ctx)).conflicts).toBe(0);
});

it("sends a merge target's additional managed membership and keeps the imported membership", async () => {
	const {
		ctx,
		connect,
		control: { google },
	} = fixture();
	await connect();
	const original = await savePerson(
		ctx,
		null,
		{
			edit: person(
				{ latin: "River West" },
				{ tags: [{ name: "Local", category: "region", source: "user" }] },
			),
			baseUpdatedAt: null,
		},
		"owner",
	);
	const imported = await createTag(ctx, { name: "Remote", category: "region" }, "owner");
	const local = google.addGroup("Local", [{ key: "myNetworkTag", value: original.tags[0]?.id }]);
	const remote = google.addGroup("Remote", [{ key: "myNetworkTag", value: imported.id }]);
	google.edit("people/river", {
		names: [{ givenName: "River", familyName: "West" }],
		memberships: [...memberships, membership(remote.resourceName)],
	});
	await apply((await preview()).previewId, [
		{ position: 1, action: "merge", personId: original.id },
	]);
	expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
	expect(google.contacts.get("people/river")?.memberships).toEqual(
		expect.arrayContaining([
			...memberships,
			membership(remote.resourceName),
			membership(local.resourceName),
		]),
	);
});

it.each(["send", "receive"])(
	"hides %s jobs from the import route and refuses imports while they run",
	async (kind) => {
		const { ctx, connect, control, client } = fixture();
		await connect();
		await savePerson(ctx, null, { edit: person({ latin: "Lake" }), baseUpdatedAt: null }, "owner");
		const { id } = await (kind === "send" ? queueSend(ctx) : queueReceive(ctx));
		expect((await client.request(`${root}/jobs/${id}`)).status).toBe(404);
		control.enqueue({}, { hold: "busy" });
		const running = work(id);
		await held(control, "busy");
		try {
			await expect(queueGoogleImport(ctx, null)).rejects.toMatchObject({
				code: "busy",
				details: { reason: "google_busy" },
			});
			expect(
				await ctx.db.selectFrom("job").select("id").where("kind", "=", "google_import").execute(),
			).toEqual([]);
		} finally {
			control.release("busy");
			await running;
		}
	},
);

async function onePreview() {
	const { connect, control } = fixture();
	await connect();
	control.google.edit("people/old", { names: [{ familyName: "Grove" }] });
	return preview();
}

it("keeps the new credential and preview after a late invalid_grant for the old account", async () => {
	const { ctx, client, connect, control, advance } = fixture();
	await connect();
	const old = await readSetting(ctx.db, "googleAuth");
	control.enqueue({ hold: "old-refresh", status: 400 });
	const refreshing = exclusiveGoogle(ctx, () => refreshGoogle(ctx));
	await held(control, "old-refresh");
	let pending: Awaited<ReturnType<typeof preview>>;
	let current: typeof old;
	try {
		expect(control.requests.at(-1)?.path).toBe("/token");
		// Another process can disconnect and reconnect after the old lease expires.
		advance(45001);
		expect((await client.request("/api/google/disconnect", { method: "POST" })).status).toBe(200);
		control.google.email = "second@example.test";
		await connect();
		control.google.edit("people/new", { names: [{ familyName: "Maple" }] });
		pending = await preview();
		current = await readSetting(ctx.db, "googleAuth");
	} finally {
		control.release("old-refresh");
		await expect(refreshing).rejects.toMatchObject({ code: "not_configured" });
	}
	expect(current.refreshEncrypted).not.toBe(old.refreshEncrypted);
	expect.soft(await readSetting(ctx.db, "googleAuth")).toEqual(current);
	expect.soft(await googleStatus(ctx)).toMatchObject({
		connected: true,
		email: control.google.email,
		reconnect: false,
		importPreview: { count: 1 },
	});
	expect(await (await client.request(`${root}/preview`)).json()).toEqual(pending);
});

it("hides the new account's preview when undo restores the old account's only link", async () => {
	const {
		ctx,
		client,
		connect,
		control: { google },
	} = fixture();
	const { previewId } = await onePreview();
	const linkEmail = google.email;
	const imported = await apply(previewId, [create(1)]);
	const mergedId = imported.created[0]?.personId ?? "";
	const kept = await savePerson(
		ctx,
		null,
		{ edit: person({ latin: "Maple" }), baseUpdatedAt: null },
		"owner",
	);
	await mergePeople(ctx, kept.id, mergedId, "owner");
	const resourceName = "people/old";
	google.deleteContact(resourceName);
	await send();
	const item = await ctx.db
		.selectFrom("review_item")
		.select("id")
		.where("kind", "=", "google_deleted")
		.where("status", "=", "open")
		.executeTakeFirstOrThrow();
	await answerReviewItem(
		ctx,
		item.id,
		{ action: "google_deleted", decision: "recreate", resourceName },
		"owner",
	);
	expect(await links()).toEqual([]);

	// Recreate releases the last link. Previewing alone doesn't rebind the link owner.
	await client.request("/api/google/disconnect", { method: "POST" });
	google.email = "second@example.test";
	await connect();
	google.edit("people/new", { names: [{ familyName: "Cedar" }] });
	const pending = await preview();
	expect((await googleStatus(ctx)).importPreview?.count).toBe(1);
	await undoMergePeople(ctx, mergedId, "owner");
	expect(await links()).toMatchObject([{ person_id: mergedId, resource_name: resourceName }]);
	expect(await stored()).toMatchObject([{ job_id: pending.previewId, email: google.email }]);
	const status = await googleStatus(ctx);
	expect(status).toMatchObject({ email: google.email, linkEmail, accountMismatch: true });
	expect(status.importPreview).toBeUndefined();
	expect((await client.request(`${root}/preview`)).status).toBe(409);
});

it("checks the connected email for preview status, opening, queueing and running an apply", async () => {
	const { ctx, client } = fixture();
	const { previewId } = await onePreview();
	const input = { previewId, decisions: [create(1)] };
	const { id } = await queueGoogleImport(ctx, input);
	// Simulate a legacy preview left behind by a credential change, including
	// the case where the job has already passed its queue-time check.
	const auth = await readSetting(ctx.db, "googleAuth");
	await writeSetting(ctx.db, ctx.now().toISOString(), "googleAuth", {
		...auth,
		email: "new@example.test",
	});
	expect((await googleStatus(ctx)).importPreview).toBeUndefined();
	expect((await client.request(`${root}/preview`)).status).toBe(409);
	await googleWorker(ctx).idle();
	expect(await result(id)).toMatchObject({ status: "failed", reason: "google_import_stale" });
	await expect(queueGoogleImport(ctx, input)).rejects.toMatchObject({
		details: { reason: "google_import_stale" },
	});
	expect(await links()).toEqual([]);
});

it("clears a previous account's stored preview when OAuth connects a different account", async () => {
	const { ctx, control, connect } = fixture();
	await onePreview();
	const auth = await readSetting(ctx.db, "googleAuth");
	await writeSetting(ctx.db, ctx.now().toISOString(), "googleAuth", {
		...auth,
		email: null,
		refreshEncrypted: null,
	});
	control.google.email = "second@example.test";
	await connect();
	expect(await stored()).toEqual([]);
});

it("discards a preview if another account connects during the listing", async () => {
	const { ctx, control, connect, advance } = fixture();
	await connect();
	control.google.edit("people/old", { names: [{ familyName: "Pine" }] });
	const { id } = await queueGoogleImport(ctx, null);
	control.enqueue({}, { hold: "listing" });
	const pending = googleWorker(ctx).idle();
	await held(control, "listing");
	expect(control.requests.at(-1)?.path).toBe("/v1/people/me/connections");
	// Another process acquires the expired Google lease. Leave the first
	// access token usable so the listing itself still succeeds.
	advance(45001);
	control.enqueue({ status: 400 });
	await expect(exclusiveGoogle(ctx, () => refreshGoogle(ctx))).rejects.toMatchObject({
		code: "not_configured",
	});
	control.google.email = "new@example.test";
	await connect();
	control.release("listing");
	await pending;
	expect(await result(id)).toMatchObject({ status: "failed", reason: "google_import_stale" });
	expect(await stored()).toEqual([]);
	expect((await googleStatus(ctx)).importPreview).toBeUndefined();
});

it("restore removes the stored preview even for the same connected account", async () => {
	const { ctx, runtime, client } = fixture();
	const { previewId } = await onePreview();
	const path = join(runtime.dataDir, "connected.zip");
	const options = {
		schemaVersion: schemaVersion(ctx.dialect),
		appVersion: "0.1.0",
		createdAt: ctx.now(),
	};
	await writeBackup(ctx, createWriteStream(path), options);
	expect(await stored()).toHaveLength(1);
	await restoreBackup(ctx, path, options);
	expect(await stored()).toEqual([]);
	const status = await googleStatus(ctx);
	expect(status.connected).toBe(true);
	expect(status.importPreview).toBeUndefined();
	expect((await client.request(`${root}/preview`)).status).toBe(409);
	await expect(queueGoogleImport(ctx, { previewId, decisions: [create(1)] })).rejects.toMatchObject(
		{ details: { reason: "google_import_stale" } },
	);
});

it("refuses an active merge target absent from the preview before importing any row", async () => {
	const {
		ctx,
		connect,
		control: { google },
	} = fixture();
	await connect();
	const local = await savePerson(
		ctx,
		null,
		{ edit: person({ latin: "Lavender" }), baseUpdatedAt: null },
		"owner",
	);
	for (const familyName of ["Cedar", "Pine"])
		google.edit(`people/${familyName}`, { names: [{ familyName }] });
	const { previewId, contacts } = await preview();
	expect(contacts[1]?.candidates).toEqual([]);
	const { id } = await queueGoogleImport(ctx, {
		previewId,
		decisions: [create(1), { position: 2, action: "merge", personId: local.id }],
	});
	await googleWorker(ctx).idle();
	expect(await result(id)).toMatchObject({ status: "failed", error: "bad_request" });
	expect(await links()).toEqual([]);
	expect(await ctx.db.selectFrom("person").select("id").execute()).toEqual([{ id: local.id }]);
});

it.each(["archived", "merged"])(
	"shows the current name and refuses a previewed candidate later %s",
	async (state) => {
		const {
			ctx,
			connect,
			client,
			control: { google },
		} = fixture();
		await connect();
		const local = await savePerson(
			ctx,
			null,
			{ edit: person({ latin: "Lavender" }), baseUpdatedAt: null },
			"owner",
		);
		google.edit("people/twin", {
			names: [{ familyName: "Lavender" }],
			biographies: [{ value: "Incoming" }],
		});
		const { previewId, contacts } = await preview();
		expect(contacts[0]?.candidates).toMatchObject([{ personId: local.id }]);
		await savePerson(
			ctx,
			local.id,
			{ edit: person({ latin: "Iris" }), baseUpdatedAt: local.updatedAt },
			"owner",
		);
		const read = async () =>
			googleImportPreviewSchema.parse(await (await client.request(`${root}/preview`)).json())
				.contacts[0]?.candidates;
		expect(await read()).toMatchObject([{ personId: local.id, displayName: "Iris" }]);
		if (state === "archived") await archivePerson(ctx, local.id, "owner");
		else {
			const keeper = await savePerson(
				ctx,
				null,
				{ edit: person({ latin: "Maple" }), baseUpdatedAt: null },
				"owner",
			);
			await mergePeople(ctx, keeper.id, local.id, "owner");
		}
		expect(await read()).toEqual([]);
		const people = () => ctx.db.selectFrom("person").selectAll().orderBy("id").execute();
		const before = await people();
		expect(
			await apply(previewId, [{ position: 1, action: "merge", personId: local.id }]),
		).toMatchObject({
			failed: [{ position: 1, message: "Choose an active previewed candidate" }],
			merged: [],
			created: [],
			skipped: [],
		});
		expect(await links()).toEqual([]);
		expect(await people()).toEqual(before);
	},
);

it("describes a stored preview's candidate from one snapshot when the contact is deleted meanwhile", async () => {
	const {
		ctx,
		runtime,
		connect,
		control: { google },
	} = fixture();
	await connect();
	const edit = person(
		{ latin: "Lavender" },
		{ identities: [identity({ latin: "Grove" }, [{ latin: "Editor" }])] },
	);
	const local = await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
	google.edit("people/twin", { names: [{ familyName: "Lavender" }] });
	await preview();
	const expected = await readGooglePreview(ctx.db);
	expect(expected.contacts[0]?.candidates).toMatchObject([
		{ personId: local.id, headline: { title: { latin: "Editor" } } },
	]);
	// Hold the roles before their titles and organizations are read.
	const result = await duringRead(
		runtime,
		new Hold(readsTable("identity")),
		(reader) => readGooglePreview(reader.ctx.db),
		() => deletePerson(ctx, local.id, { deleteCards: false }, "owner"),
	);
	expect(result).toEqual(expected);
});

// Apply batches preview positions, including omitted rows. Leave a gap so
// the second chosen contact requires a fresh Google read.
async function twoBatches() {
	const {
		ctx,
		connect,
		control: { google },
	} = fixture();
	await connect();
	for (let i = 1; i <= batchSize + 2; i++)
		google.edit(`people/leaf${i}`, { names: [{ familyName: `Leaf${i}` }] });
	const { previewId } = await preview();
	return queueGoogleImport(ctx, {
		previewId,
		decisions: [1, batchSize + 1, batchSize + 2].map(create),
	});
}

async function queuedAfterFirstBatch() {
	const { ctx, control } = fixture();
	const { id } = await twoBatches();
	control.enqueue(
		{},
		{},
		{},
		{ status: 503, retryAfterSeconds: 0 },
		{ status: 503, retryAfterSeconds: 0 },
		{ status: 503, retryAfterSeconds: 0 },
	);
	await googleWorker(ctx).idle();
	expect(await getJob(ctx.db, id)).toMatchObject({ status: "queued", attempts: 1 });
	const [first] = await links();
	expect.assert(first);
	expect(first.resource_name).toBe("people/leaf1");
	expect((await stored()).filter((row) => row.saved_json)).toHaveLength(1);
	expect(await result(id)).toEqual({ status: "queued" });
	return { id, first };
}

it("reports the committed batch when cancelled during retry backoff without calling Google again", async () => {
	const { ctx, client, control, advance } = fixture();
	const { id, first } = await queuedAfterFirstBatch();
	const start = control.requests.length;
	expect((await client.request("/api/google/cancel", { method: "POST" })).status).toBe(204);
	expect(await result(id)).toEqual({ status: "queued" });
	expect(await getJob(ctx.db, id)).toMatchObject({ payload: "cancel", result: null });
	advance(5001);
	await work(id);
	expect(control.requests.slice(start)).toEqual([]);
	expect(await links()).toEqual([first]);
	expect(await ctx.db.selectFrom("person").select("id").execute()).toEqual([
		{ id: first.person_id },
	]);
	expect(await result(id)).toEqual({
		status: "done",
		cancelled: true,
		saved: 1,
		report: {
			created: [{ personId: first.person_id, position: 1 }],
			merged: [],
			skipped: Array.from({ length: batchSize + 1 }, (_, i) => i + 2),
			failed: [],
			notices: [],
		},
	});
	expect(await stored()).toEqual([]);
});

it.each(["disconnect", "disabled", "mismatch", "different email"])(
	"does not recover a cancelled retry for an unavailable preview after %s",
	async (state) => {
		const { ctx, client, control, advance } = fixture();
		const { id } = await queuedAfterFirstBatch();
		await cancelSend(ctx);
		if (state === "disconnect") {
			expect((await client.request("/api/google/disconnect", { method: "POST" })).status).toBe(200);
			expect(await stored()).toEqual([]);
		} else {
			// Model credentials or link ownership changing with the preview still on disk.
			const at = ctx.now().toISOString();
			const auth = await readSetting(ctx.db, "googleAuth");
			if (state === "disabled") auth.refreshEncrypted = null;
			else if (state === "different email") auth.email = "other@example.test";
			await writeSetting(ctx.db, at, "googleAuth", auth);
			if (state !== "disabled") {
				const run = await readSetting(ctx.db, "googleRun");
				await writeSetting(ctx.db, at, "googleRun", { ...run, linkEmail: "other@example.test" });
			}
		}
		const rows = await stored();
		const start = control.requests.length;
		advance(5001);
		await work(id);
		expect(await result(id)).toEqual({ status: "done", cancelled: true });
		expect(control.requests.slice(start)).toEqual([]);
		expect(await stored()).toEqual(rows);
	},
);

it("cancelling a new preview does not consume a failed apply's saved rows", async () => {
	const { ctx, control } = fixture();
	const { previewId } = await onePreview();
	const { id } = await queueGoogleImport(ctx, { previewId, decisions: [create(1)] });
	await ctx.db.updateTable("job").set({ max_attempts: 1 }).where("id", "=", id).execute();
	using save = vi.spyOn(imports, "reportSave").mockRejectedValueOnce(new Error("Interrupted"));
	await googleWorker(ctx).idle();
	expect(save).toHaveBeenCalledOnce();
	expect((await result(id)).status).toBe("failed");
	const rows = await stored();
	expect(rows[0]?.saved_json).toBeTruthy();
	const next = await queueGoogleImport(ctx, null);
	const start = control.requests.length;
	await cancelSend(ctx);
	await work(next.id);
	expect(await result(next.id)).toEqual({ status: "done", cancelled: true });
	expect(control.requests.slice(start)).toEqual([]);
	expect(await stored()).toEqual(rows);
});

it("resumes after a retryable second batch failure and counts each saved contact once", async () => {
	const { ctx, advance } = fixture();
	const { id, first } = await queuedAfterFirstBatch();
	advance(5001);
	await work(id);
	const { report } = await result(id);
	expect(report?.created).toEqual([
		{ personId: first.person_id, position: 1 },
		{ personId: expect.any(String), position: batchSize + 1 },
		{ personId: expect.any(String), position: batchSize + 2 },
	]);
	expect(report?.skipped).toHaveLength(batchSize - 1);
	expect(await links()).toHaveLength(3);
	expect(await ctx.db.selectFrom("person").select("id").execute()).toHaveLength(3);
	expect(await stored()).toEqual([]);
});

it("cancelling after the first apply commit prevents the next batch read", async () => {
	const { ctx, control } = fixture();
	const { id } = await twoBatches();
	// Cancel after the last chosen row's check, before the worker starts the next batch.
	const reportSave = imports.reportSave;
	using saved = vi.spyOn(imports, "reportSave").mockImplementationOnce(async (...args) => {
		const personId = await reportSave(...args);
		await cancelSend(ctx);
		return personId;
	});
	await work(id);
	expect(saved).toHaveBeenCalledOnce();
	expect(control.requests.filter((r) => r.path === "/v1/people:batchGet")).toHaveLength(1);
	const { cancelled, report } = await result(id);
	expect(cancelled).toBe(true);
	expect(report?.created).toMatchObject([{ position: 1 }]);
	expect(report?.skipped.slice(-2)).toEqual([batchSize + 1, batchSize + 2]);
	expect(await links()).toHaveLength(1);
});

it("cancel during the second apply read preserves saved rows and skips the remaining contacts", async () => {
	const { ctx, control } = fixture();
	const { id } = await twoBatches();
	control.enqueue({}, {}, {}, { hold: "second" });
	const running = work(id);
	await held(control, "second");
	expect(control.requests.at(-1)?.path).toBe("/v1/people:batchGet");
	expect(await links()).toHaveLength(1);
	await cancelSend(ctx);
	control.release("second");
	await running;
	const { cancelled, report } = await result(id);
	expect(cancelled).toBe(true);
	expect(report?.created).toMatchObject([{ position: 1 }]);
	expect(report?.skipped.slice(-2)).toEqual([batchSize + 1, batchSize + 2]);
	expect(await links()).toHaveLength(1);
	expect(await ctx.db.selectFrom("person").select("id").execute()).toHaveLength(1);
});

async function holdApply() {
	const { ctx, control } = fixture();
	const { previewId } = await onePreview();
	const { id } = await queueGoogleImport(ctx, { previewId, decisions: [create(1)] });
	control.enqueue({}, {}, { hold: "apply" });
	const running = googleWorker(ctx).idle();
	await held(control, "apply");
	expect(control.requests.at(-1)?.path).toBe("/v1/people:batchGet");
	return { id, running };
}

it("skips a due daily send while an import apply is running", async () => {
	const { ctx, control } = fixture();
	const { running } = await holdApply();
	await enableDaily();
	const sends = () =>
		ctx.db.selectFrom("job").select("id").where("kind", "=", "google_send").execute();
	try {
		await dailySend(ctx);
		expect(await sends()).toEqual([]);
	} finally {
		control.release("apply");
		await running;
	}
	await dailySend(ctx);
	expect(await sends()).toHaveLength(1);
});

it("fails the job as stale if its preview disappears during apply", async () => {
	const { ctx, control } = fixture();
	const { id, running } = await holdApply();
	await ctx.db.deleteFrom("google_import").execute();
	control.release("apply");
	await running;
	expect(await result(id)).toMatchObject({ status: "failed", reason: "google_import_stale" });
	expect(await links()).toEqual([]);
});

it.each(["preview", "apply"])(
	"an expired %s attempt cannot checkpoint over a running successor",
	async (kind) => {
		const { ctx, control, advance, connect } = fixture();
		const applying = kind === "apply";
		let id: string;
		let running: Promise<void>;
		if (applying) {
			({ id, running } = await holdApply());
		} else {
			await connect();
			control.google.edit("people/old", { names: [{ familyName: "Grove" }] });
			({ id } = await queueGoogleImport(ctx, null));
			control.enqueue({}, { hold: "preview" });
			running = googleWorker(ctx).idle();
			await held(control, "preview");
		}
		advance(60001);
		control.enqueue({}, { hold: "successor" });
		const successor = googleWorker(ctx).idle();
		await held(control, "successor");
		control.release(kind);
		await running;
		try {
			expect(await getJob(ctx.db, id)).toMatchObject({
				status: "running",
				attempts: 2,
				result: null,
			});
			expect(await links()).toEqual([]);
			expect((await stored()).map((r) => r.saved_json)).toEqual(applying ? [null] : []);
		} finally {
			control.release("successor");
			await successor;
		}
		expect(await result(id)).toMatchObject({ status: "done" });
		expect(await links()).toHaveLength(applying ? 1 : 0);
		expect(await stored()).toHaveLength(applying ? 0 : 1);
	},
);

it("refuses permanent deletion while applying a Google import", async () => {
	const { ctx, control } = fixture();
	const saved = await savePerson(
		ctx,
		null,
		{ edit: person({ latin: "Local" }), baseUpdatedAt: null },
		"owner",
	);
	const { running } = await holdApply();
	try {
		await expect(
			deletePerson(ctx, saved.id, { deleteCards: false }, "owner"),
		).rejects.toMatchObject({ code: "busy", details: { reason: "google_busy" } });
	} finally {
		control.release("apply");
		await running;
	}
	await deletePerson(ctx, saved.id, { deleteCards: false }, "owner");
	expect(await links()).toHaveLength(1);
});

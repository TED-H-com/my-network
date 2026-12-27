import { expect, it, vi } from "vitest";
import { googleFixture } from "../../../test/helpers/google.ts";
import { contact, identity, person } from "../../../test/helpers/people.ts";
import { waitFor } from "../../../tools/mock-upstream/testkit.ts";
import { editFromDetail, personEditSchema } from "../../shared/edit.ts";
import { mergePeople } from "../domain/merge.ts";
import { getPerson, savePerson } from "../domain/people.ts";
import { reviewPayload } from "../domain/review.ts";
import { answerReviewItem } from "../domain/review-actions.ts";
import { readSetting, writeSetting } from "../domain/settings.ts";
import { createTag } from "../domain/tags.ts";
import { getJob } from "../jobs/queue.ts";
import { mask } from "./fields.ts";
import {
	cancelSend,
	dailySend,
	googleStatus,
	googleWorker,
	queueReceive,
	queueSend,
} from "./jobs.ts";
import { exclusiveGoogle, startOverGoogle } from "./sync.ts";

const fixture = googleFixture({ restoreMocks: true });
const phone = { type: "workMobile", value: "+886912345678,123" };
const path = "/v1/people/me/connections";
const state = () => readSetting(fixture().ctx.db, "googleRun");
const links = () => fixture().ctx.db.selectFrom("google_link").selectAll().execute();
const open = () =>
	fixture().ctx.db.selectFrom("review_item").selectAll().where("status", "=", "open").execute();
async function send() {
	const { ctx } = fixture();
	await queueSend(ctx);
	await googleWorker(ctx).idle();
	return (await googleStatus(ctx)).last;
}
async function receive() {
	const { ctx } = fixture();
	const { id } = await queueReceive(ctx);
	await googleWorker(ctx).idle();
	const job = await getJob(ctx.db, id);
	expect(job.status, job.lastError).toBe("done");
	const result = (await googleStatus(ctx)).lastReceive;
	expect(result?.jobId).toBe(id);
	return result;
}
async function setup(edit = person({ latin: "Taylor" })) {
	const { ctx, connect, control } = fixture();
	const api = await connect();
	const first = await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
	expect(await send()).toMatchObject({ created: 1 });
	const [link] = await links();
	if (!link) throw new Error("Expected link");
	const resource = link.resource_name;
	const google = control.google;
	const patch = (fields: Record<string, unknown>) => google.edit(resource, fields);
	const detail = () => getPerson(ctx.db, first.id);
	return { ...fixture(), api, first, link, resource, google, patch, detail };
}
async function question() {
	const [row] = await open();
	if (!row || (row.kind !== "google_update" && row.kind !== "google_conflict"))
		throw new Error("Missing Google question");
	const { kind: action, id } = row;
	const payload = reviewPayload(row, action);
	const { etag, hash } = payload;
	const choose = (
		decision: "take_google" | "later" | "keep_mine" | "send_mine" | "keep_google",
	) => {
		const answer =
			decision === "keep_mine"
				? { action: "google_update" as const, decision, etag, hash }
				: decision === "send_mine" || decision === "keep_google"
					? { action: "google_conflict" as const, decision, etag, hash }
					: { action, decision, etag, hash };
		return answerReviewItem(fixture().ctx, id, answer, "owner");
	};
	return { id, action, payload, choose };
}
it("reviews just the added work phone and restores the previous edit from one log entry", async () => {
	const { first, patch, ctx, detail, google, resource } = await setup(
		person(
			{ latin: "Taylor" },
			{
				identities: [identity({ latin: "Studio" }, [])],
				contacts: [contact("phone", "0933333333")],
			},
		),
	);
	const original = google.contacts.get(resource)?.phoneNumbers;
	if (!Array.isArray(original)) throw new Error("Missing phone");
	patch({ phoneNumbers: [phone, ...original] });
	expect(await receive()).toMatchObject({ changed: 1, deleted: 0, unlinked: 0 });
	const { action, choose, payload } = await question();
	expect(action).toBe("google_update");
	expect(payload.google).toEqual({ phones: { entries: [], added: [phone] } });
	expect(payload.received?.destinations).toEqual([{ value: phone.value, role: "Studio" }]);
	expect(await detail()).toEqual(first);
	await choose("take_google");
	const after = await detail();
	expect(after.contacts).toEqual(first.contacts);
	expect(after.identities[0]?.contacts).toMatchObject([
		{ value: "+886912345678", extension: "123", kind: "mobile" },
	]);
	const changes = await ctx.db
		.selectFrom("change_log")
		.selectAll()
		.where("entity_id", "=", first.id)
		.where("action", "=", "update")
		.execute();
	expect(changes).toHaveLength(1);
	const edit = personEditSchema.parse(JSON.parse(changes[0]?.before_json ?? "null"));
	expect(edit).toEqual(editFromDetail(first));
	expect(await send()).toMatchObject({ unchanged: 1 });
	expect(await receive()).toMatchObject({ changed: 0 });
	const restored = await savePerson(
		ctx,
		first.id,
		{ edit, baseUpdatedAt: after.updatedAt },
		"owner",
	);
	expect(editFromDetail(restored)).toEqual(editFromDetail(first));
});
it("defers across sends and full sync, then Keep mine immediately restores just the changed field", async () => {
	const { patch, google, resource } = await setup();
	patch({ phoneNumbers: [phone] });
	await receive();
	const { id, choose } = await question();
	await choose("later");
	expect(await send()).toMatchObject({ skipped: 1 });
	const token = (await state()).syncToken;
	if (!token) throw new Error("Missing token");
	google.ageToken(token);
	expect(await receive()).toMatchObject({ changed: 0 });
	expect(await open()).toHaveLength(1);
	expect(await question()).toMatchObject({ id, payload: { deferred: true } });
	await choose("keep_mine");
	expect(google.contacts.get(resource)?.phoneNumbers).toEqual([]);
	expect(await send()).toMatchObject({ unchanged: 1 });
	expect(await receive()).toMatchObject({ changed: 0 });
});
it("takes a reading, nickname and managed labels, leaving composed fields for the next send", async () => {
	const { first, google, patch, detail, resource } = await setup(
		person(
			{ latin: "Taylor" },
			{
				nickname: "T",
				note: "Original",
				identities: [identity({ latin: "Studio" }, [{ latin: "Owner" }])],
				tags: [{ category: "region", name: "West", source: "user" }],
			},
		),
	);
	const membership = (contactGroupResourceName: string) => ({
		contactGroupMembership: { contactGroupResourceName },
	});
	const east = await createTag(fixture().ctx, { category: "region", name: "East" }, "owner");
	const group = google.addGroup(east.name, [{ key: "myNetworkTag", value: east.id }]);
	const memberships = [
		membership("contactGroups/myContacts"),
		membership(group.resourceName),
		membership("contactGroups/starred"),
	];
	patch({
		names: [{ givenName: "Changed", phoneticFamilyName: "Read" }],
		nicknames: [{ value: "Tay" }],
		organizations: [{ name: "Studio", title: "Chief" }],
		biographies: [{ value: "Google" }],
		addresses: [{ streetAddress: "123 St" }],
		memberships,
	});
	await receive();
	const { payload, choose } = await question();
	expect(payload.received?.manual).toEqual(["name", "organization", "addresses", "notes"]);
	expect(payload.google.labels).toEqual([east.name]);
	expect(payload.mine.labels).toEqual(["West"]);
	await choose("take_google");
	const current = await detail();
	expect(current).toMatchObject({
		reading: "Read",
		nickname: "Tay",
		name: first.name,
		note: "Original",
		tags: [{ id: east.id }],
		contacts: [],
		identities: first.identities,
	});
	expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
	expect(google.contacts.get(resource)).toMatchObject({
		names: [{ phoneticFamilyName: "Read" }],
		organizations: [{ title: "Owner" }],
		biographies: [{ value: "Original" }],
		addresses: [],
		memberships,
	});
	expect(await receive()).toMatchObject({ changed: 0 });
});
it("keeps local edits in other fields and sends them after Take on a conflict", async () => {
	const { ctx, patch, first, detail, google, resource } = await setup();
	await savePerson(
		ctx,
		first.id,
		{ edit: { ...editFromDetail(first), note: "Written here" }, baseUpdatedAt: first.updatedAt },
		"owner",
	);
	patch({
		emailAddresses: [{ type: "home", value: "t@example.com" }],
		urls: [{ value: "https://example.com" }],
	});
	await receive();
	const { action, choose } = await question();
	expect(action).toBe("google_conflict");
	await choose("take_google");
	expect(await detail()).toMatchObject({
		note: "Written here",
		contacts: [{ kind: "email" }, { kind: "website" }],
	});
	expect(await send()).toMatchObject({ updated: 1 });
	expect(google.contacts.get(resource)).toMatchObject({ biographies: [{ value: "Written here" }] });
});
it("pairs by value and extension after a reorder and removes only the identified detail", async () => {
	const { patch, first, detail } = await setup(
		person(
			{ latin: "Taylor" },
			{
				contacts: [
					contact("phone", "0912345678", { extension: "123" }),
					contact("phone", "0912345678", { extension: "124" }),
				],
			},
		),
	);
	patch({ phoneNumbers: [{ value: "+886912345678,124", type: "Office" }] });
	await receive();
	const { payload, choose } = await question();
	expect(payload.google.phones?.entries).toEqual([{ value: "+886912345678,124", type: "Office" }]);
	await choose("take_google");
	expect((await detail()).contacts).toMatchObject([
		{ id: first.contacts[1]?.id, label: "Office", extension: "124" },
	]);
});
it("leaves extra organizations and nicknames untouched on Keep mine", async () => {
	const { patch, control, google } = await setup();
	patch({
		organizations: [{ name: "Previous", title: "Lead" }],
		nicknames: [{ value: "A" }, { value: "B" }],
	});
	await receive();
	await (await question()).choose("keep_mine");
	expect(control.requests.some((r) => r.path.endsWith("batchUpdateContacts"))).toBe(false);
	google.ageToken((await state()).syncToken ?? "");
	expect(await receive()).toMatchObject({ changed: 0 });
});
it.each(["stop", "recreate"] as const)(
	"receives a deletion and honors %s without deleting here",
	async (decision) => {
		const { google, resource, ctx, detail, first } = await setup();
		await receive();
		google.deleteContact(resource);
		expect(await receive()).toMatchObject({ deleted: 1 });
		const [row] = await open();
		expect(row?.kind).toBe("google_deleted");
		await answerReviewItem(
			ctx,
			row?.id ?? "",
			{ action: "google_deleted", decision, resourceName: resource },
			"owner",
		);
		expect(await detail()).toEqual(first);
		if (decision === "stop") {
			google.edit(resource, { phoneNumbers: [phone] });
			expect(await receive()).toMatchObject({ changed: 0, unlinked: 0 });
			expect((await links())[0]?.deleted_in_google).toBe(1);
		} else {
			expect(await links()).toHaveLength(0);
			expect(await send()).toMatchObject({ created: 1 });
		}
	},
);
it("follows previous resource names without batchGet and skips merged people", async () => {
	const { ctx, google, resource, control, first } = await setup();
	const other = await savePerson(
		ctx,
		null,
		{ edit: person({ latin: "Alex" }), baseUpdatedAt: null },
		"owner",
	);
	await send();
	await receive();
	await mergePeople(ctx, first.id, other.id, "owner");
	const extra = (await links()).find((row) => row.person_id === other.id);
	google.edit(extra?.resource_name ?? "", { phoneNumbers: [phone] });
	const name = google.rename(resource);
	google.edit(name, { nicknames: [{ value: "New" }] });
	const start = control.requests.length;
	expect(await receive()).toMatchObject({ changed: 1, unlinked: 0 });
	expect(control.requests.slice(start).some((r) => r.path.endsWith("batchGet"))).toBe(false);
	expect(await links()).toContainEqual(
		expect.objectContaining({ resource_name: name, person_id: first.id }),
	);
	expect(await open()).toHaveLength(1);
	await (await question()).choose("take_google");
});
it("matches paging parameters, retries expired tokens, and only counts unlinked contacts", async () => {
	const { control, google, patch } = await setup();
	for (let i = 0; i < 1000; i++) google.edit(`people/c${i}`, {});
	const spy = vi.spyOn(globalThis, "fetch");
	expect(await receive()).toMatchObject({ unlinked: 1000, changed: 0 });
	const pages = () =>
		spy.mock.calls
			.filter(([url]) => String(url).includes(path))
			.map(([url]) => new URL(String(url)));
	expect(pages()).toHaveLength(2);
	const page = pages()[1];
	if (!page) throw new Error("Missing page");
	expect(Object.fromEntries(page.searchParams)).toMatchObject({
		personFields: `${mask},metadata`,
		pageSize: "1000",
		requestSyncToken: "true",
		pageToken: expect.any(String),
	});
	const bad = new URL(page);
	bad.searchParams.set("pageSize", "5");
	const bearer = [...google.access.keys()][0];
	expect((await fetch(bad, { headers: { authorization: `Bearer ${bearer}` } })).status).toBe(400);
	patch({ phoneNumbers: [phone] });
	expect(await receive()).toMatchObject({ changed: 1, unlinked: 0 });
	google.ageToken((await state()).syncToken ?? "");
	expect(await receive()).toMatchObject({ changed: 0, unlinked: 1000 });
	expect(control.requests.some((r) => r.responseStatus === 410)).toBe(true);
	expect(await links()).toHaveLength(1);
	expect(await open()).toHaveLength(1);
});
it("ignores stale and equal instants across languages but detects a nanosecond change", async () => {
	const { ctx, link, resource, google, patch } = await setup(
		person({ latin: "Taylor", local: "王" }),
	);
	await writeSetting(ctx.db, ctx.now().toISOString(), "preferences", {
		...(await readSetting(ctx.db, "preferences")),
		language: "en",
	});
	expect(await receive()).toMatchObject({ changed: 0 });
	const time = JSON.parse(link.baseline_json).phoneNumbers.updateTime as string;
	for (const suffix of ["000000+00:00", "000001Z"]) {
		const { person } = patch({ phoneNumbers: [phone] });
		google.contacts.set(resource, {
			...person,
			metadata: {
				sources: [{ type: "CONTACT", etag: person.etag, updateTime: time.slice(0, -1) + suffix }],
			},
		});
		expect(await receive()).toMatchObject({ changed: suffix.endsWith("Z") ? 1 : 0 });
	}
	expect((await question()).action).toBe("google_update");
});
it("refuses changed copies and stale local edits before changing either side", async () => {
	const { ctx, patch, detail, first } = await setup();
	patch({ phoneNumbers: [phone] });
	await receive();
	const { choose } = await question();
	patch({ phoneNumbers: [{ ...phone, type: "Home" }] });
	await expect(choose("keep_mine")).rejects.toMatchObject({ code: "conflict" });
	const refreshed = await question();
	await savePerson(
		ctx,
		first.id,
		{ edit: { ...editFromDetail(first), nickname: "Edited" }, baseUpdatedAt: first.updatedAt },
		"owner",
	);
	await expect(refreshed.choose("take_google")).rejects.toMatchObject({ code: "conflict" });
	expect((await question()).action).toBe("google_conflict");
	expect((await detail()).contacts).toEqual([]);
});
it("rejects a different account and forgets the receive result and token on start over", async () => {
	const { ctx, client, google, connect } = await setup();
	await receive();
	expect((await state()).syncToken).toBeTruthy();
	const linkEmail = google.email;
	await client.request("/api/google/disconnect", { method: "POST" });
	google.email = "next@example.com";
	await connect();
	await expect(queueReceive(ctx)).rejects.toMatchObject({ code: "conflict" });
	await startOverGoogle(ctx, { linkEmail, email: google.email });
	expect(await state()).toEqual({ last: null, pending: 0, linkEmail: null });
});
it("shares the send lease and cancels during the first page without advancing the token", async () => {
	const { ctx, control } = await setup();
	control.enqueue({}, { delayMs: 180 });
	const task = receive();
	await waitFor(() => control.requests.some((r) => r.path === path));
	await expect(exclusiveGoogle(ctx, async () => {})).rejects.toMatchObject({
		details: { reason: "google_busy" },
	});
	await cancelSend(ctx);
	expect(await task).toMatchObject({ cancelled: true });
	expect((await state()).syncToken).toBeUndefined();
});
it("receives before daily sending and holds pending questions for Review", async () => {
	const { ctx, advance, patch } = await setup();
	advance(86400000);
	await writeSetting(ctx.db, ctx.now().toISOString(), "googleOptions", {
		daily: true,
		tagIds: null,
	});
	patch({ phoneNumbers: [phone] });
	await dailySend(ctx);
	await googleWorker(ctx).idle();
	expect(await googleStatus(ctx)).toMatchObject({
		lastReceive: { changed: 1 },
		last: { skipped: 1 },
		conflicts: 1,
	});
});

it("keeps the previous token and no partial questions when a later page fails", async () => {
	const { ctx, patch, control, google } = await setup();
	await receive();
	const before = await state();
	patch({ phoneNumbers: [phone] });
	for (let i = 0; i < 1000; i++) google.edit(`people/c${i}`, {});
	control.enqueue({}, {}, { status: 403 });
	const { id } = await queueReceive(ctx);
	await googleWorker(ctx).idle();
	expect((await getJob(ctx.db, id)).status).toBe("failed");
	expect(await state()).toMatchObject({
		syncToken: before.syncToken,
		last: before.last,
		lastReceive: { httpStatus: 403, failed: 1 },
	});
	expect(await open()).toHaveLength(0);
	expect(await receive()).toMatchObject({ changed: 1, unlinked: 1000 });
});
it("recognizes ErrorInfo expiry without relying on status 410", async () => {
	const { control, patch } = await setup();
	await receive();
	patch({ phoneNumbers: [phone] });
	control.enqueue(
		{},
		{
			status: 400,
			value: {
				error: {
					details: [
						{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "EXPIRED_SYNC_TOKEN" },
					],
				},
			},
		},
	);
	expect(await receive()).toMatchObject({ changed: 1 });
});
it("keeps a reset made during a receive free of the old token and result", async () => {
	const { ctx, control, google, patch } = await setup();
	patch({ phoneNumbers: [phone] });
	const { id } = await queueReceive(ctx);
	control.enqueue({}, { delayMs: 350 });
	const work = googleWorker(ctx).idle();
	await waitFor(() => control.requests.some((r) => r.path === path));
	const email = "new@example.com";
	await writeSetting(ctx.db, ctx.now().toISOString(), "googleAuth", {
		...(await readSetting(ctx.db, "googleAuth")),
		email,
	});
	await startOverGoogle(ctx, { email, linkEmail: google.email });
	await work;
	expect((await getJob(ctx.db, id)).result).toMatchObject({ cancelled: true });
	expect(await state()).toEqual({ linkEmail: null, pending: 0, last: null });
	expect(await open()).toHaveLength(0);
});
it("refreshes on an etag race during Keep mine and dismisses a later reversion", async () => {
	const { patch, control, google, resource } = await setup();
	patch({ phoneNumbers: [phone] });
	await receive();
	const { choose } = await question();
	control.enqueue({}, {}, {}, { delayMs: 250 });
	const answering = expect(choose("keep_mine")).rejects.toMatchObject({ code: "conflict" });
	await waitFor(() => control.requests.some((r) => r.path.endsWith("batchUpdateContacts")));
	const newer = { type: "Home", value: "+886933333333" };
	patch({ phoneNumbers: [newer] });
	await answering;
	expect(google.contacts.get(resource)?.phoneNumbers).toEqual([newer]);
	expect((await question()).payload.google.phones?.added).toEqual([newer]);
	patch({ phoneNumbers: [] });
	await receive();
	expect(await open()).toHaveLength(0);
});
it("offers Take for a send conflict and does not apply changes outside its preview", async () => {
	const { ctx, first, patch, detail } = await setup(person({ latin: "Taylor" }, { nickname: "T" }));
	await savePerson(
		ctx,
		first.id,
		{ edit: { ...editFromDetail(first), nickname: "Mine" }, baseUpdatedAt: first.updatedAt },
		"owner",
	);
	patch({ nicknames: [{ value: "Theirs" }], phoneNumbers: [phone] });
	expect(await send()).toMatchObject({ conflicts: 1 });
	const { payload, choose } = await question();
	expect(payload.take?.after).toEqual({ nickname: { entries: [{ value: "Theirs" }] } });
	await choose("take_google");
	expect(await detail()).toMatchObject({ nickname: "Theirs", contacts: [] });
	expect(await receive()).toMatchObject({ changed: 1 });
	expect((await question()).payload.google.phones?.added).toEqual([phone]);
});
it("keeps an accepted Google title when only an extra organization changes", async () => {
	const { ctx, first, patch, google, resource, control } = await setup(
		person(
			{ latin: "Taylor" },
			{ identities: [identity({ latin: "Studio" }, [{ latin: "Owner" }])] },
		),
	);
	const edit = editFromDetail(first);
	const title = edit.identities[0]?.titles[0];
	if (!title) throw new Error("Missing title");
	title.title.latin = "President";
	await savePerson(ctx, first.id, { edit, baseUpdatedAt: first.updatedAt }, "owner");
	const accepted = { name: "Studio", title: "Director" };
	patch({ organizations: [accepted] });
	await send();
	await (await question()).choose("keep_google");
	expect(await receive()).toMatchObject({ changed: 0 });
	const rows = [accepted, { name: "Previous", location: "Taipei" }];
	patch({ organizations: rows });
	await receive();
	await (await question()).choose("keep_mine");
	expect(google.contacts.get(resource)?.organizations).toEqual(rows);
	expect(control.requests.some((r) => r.path.endsWith("batchUpdateContacts"))).toBe(false);
});
it("settles folded links in a single snapshot and never guesses between former owners", async () => {
	const { ctx, google, resource } = await setup();
	await savePerson(ctx, null, { edit: person({ latin: "Alex" }), baseUpdatedAt: null }, "owner");
	await send();
	await receive();
	const other = (await links()).find((row) => row.resource_name !== resource);
	if (!other) throw new Error("Expected two contacts");
	const name = google.rename(resource);
	google.fold(other.resource_name, name);
	expect(await receive()).toMatchObject({ unlinked: 0, changed: 2 });
	const questions = await open();
	expect(questions).toHaveLength(2);
	for (const row of questions)
		expect(reviewPayload(row, "google_deleted").mergedWith?.resourceName).toBe(name);
});
it("does not turn matching edits or a derived unstructured name into a question", async () => {
	const { ctx, first, patch, google, resource } = await setup();
	const names = google.contacts.get(resource)?.names;
	if (!Array.isArray(names)) throw new Error("Expected names");
	await savePerson(
		ctx,
		first.id,
		{ edit: { ...editFromDetail(first), nickname: "Tay" }, baseUpdatedAt: first.updatedAt },
		"owner",
	);
	patch({ names: [{ ...names[0], unstructuredName: "Taylor" }], nicknames: [{ value: "Tay" }] });
	expect(await receive()).toMatchObject({ changed: 0 });
	expect(await open()).toHaveLength(0);
	expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
});
it("sends the local version on a received conflict and remembers Keep Google's on the next one", async () => {
	const { ctx, first, patch, google, resource, detail } = await setup(
		person({ latin: "Taylor" }, { nickname: "T" }),
	);
	await savePerson(
		ctx,
		first.id,
		{ edit: { ...editFromDetail(first), nickname: "Here" }, baseUpdatedAt: first.updatedAt },
		"owner",
	);
	patch({ nicknames: [{ value: "There" }] });
	await receive();
	await (await question()).choose("send_mine");
	expect(google.contacts.get(resource)?.nicknames).toEqual([{ value: "Here" }]);
	const local = await detail();
	await savePerson(
		ctx,
		first.id,
		{ edit: { ...editFromDetail(local), nickname: "Mine" }, baseUpdatedAt: local.updatedAt },
		"owner",
	);
	patch({ nicknames: [{ value: "Theirs" }] });
	await receive();
	await (await question()).choose("keep_google");
	google.ageToken((await state()).syncToken ?? "");
	expect(await receive()).toMatchObject({ changed: 0 });
	expect(await send()).toMatchObject({ unchanged: 1 });
	expect(google.contacts.get(resource)?.nicknames).toEqual([{ value: "Theirs" }]);
});
it("reports Google receive status and the open kind through CLI and read-only MCP", async () => {
	const { ctx, patch } = await setup();
	patch({ phoneNumbers: [phone] });
	const { Command } = await import("commander");
	const cli = await import("../../cli/common.ts");
	const { googleCommands } = await import("../../cli/commands/google.ts");
	vi.spyOn(cli, "withRuntime").mockImplementation(async (_, work) => work(ctx));
	const output = vi.spyOn(cli, "out").mockImplementation(() => {});
	const run = async (...args: string[]) => {
		const command = new Command();
		googleCommands(command);
		await command.parseAsync(["google", ...args], { from: "user" });
	};
	await run("receive", "--json");
	expect(JSON.parse(output.mock.calls[0]?.[0] ?? "")).toMatchObject({ changed: 1 });
	await run("status");
	expect(output).toHaveBeenCalledWith(expect.stringContaining("Last receive: 2026"));
	await run("receive");
	expect(output).toHaveBeenCalledWith(expect.stringContaining("Changed: 0"));
	const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
	const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
	const { createMcpServer } = await import("../mcp/server.ts");
	const [local, remote] = InMemoryTransport.createLinkedPair();
	const server = createMcpServer(ctx, { scope: "read", actor: "token:test" });
	const client = new Client({ name: "test", version: "1" });
	try {
		await server.connect(remote);
		await client.connect(local);
		const read = async (name: string) => {
			const result = await client.callTool({ name, arguments: {} });
			const [item] = Array.isArray(result.content) ? result.content : [];
			return JSON.parse(item.text);
		};
		expect(await read("get_dashboard")).toMatchObject({ review: { byKind: { google_update: 1 } } });
		const status = await read("get_google_sync_status");
		expect(status).toMatchObject({ conflicts: 1, lastReceive: { changed: 0 } });
		expect(status).not.toHaveProperty("syncToken");
	} finally {
		await client.close();
	}
});
it("retains the past-job guard when Keep Google's declines a move during receive", async () => {
	const { ctx, patch, google, resource } = await setup(
		person(
			{ latin: "Taylor" },
			{ identities: [identity({ latin: "North" }, [{ latin: "Director" }])] },
		),
	);
	await ctx.db.updateTable("organization").set({ name_latin: "South" }).execute();
	const north = { name: "North", title: "VP" };
	patch({ organizations: [north] });
	await receive();
	await (await question()).choose("keep_google");
	expect(JSON.parse((await links())[0]?.baseline_json ?? "{}").organizations.keptPastJob).toBe(
		true,
	);
	await ctx.db.updateTable("identity_title").set({ title_latin: "Chair" }).execute();
	expect(await send()).toMatchObject({ conflicts: 1 });
	await (await question()).choose("send_mine");
	expect(google.contacts.get(resource)?.organizations).toMatchObject([
		{ name: "South", title: "Chair" },
		north,
	]);
});
it("refuses a mismatched contact kind and leaves ambiguous nicknames for manual editing", async () => {
	const { ctx, first, patch, detail } = await setup(
		person({ latin: "Taylor" }, { nickname: "T", contacts: [contact("phone", "0912345678")] }),
	);
	const edit = editFromDetail(first);
	const original = edit.contacts[0];
	if (!original) throw new Error("Expected a contact");
	original.kind = "email";
	original.value = "taylor@example.com";
	await savePerson(ctx, first.id, { edit, baseUpdatedAt: first.updatedAt }, "owner");
	patch({
		phoneNumbers: [{ value: "+886912345678", type: "Office" }],
		nicknames: [{ value: "A" }, { value: "B" }],
	});
	await receive();
	const { payload, choose } = await question();
	expect(payload.received?.manual).toEqual(["nickname", "phones"]);
	await choose("take_google");
	expect(await detail()).toMatchObject({
		nickname: "T",
		contacts: [{ kind: "email", value: "taylor@example.com" }],
	});
});
it("reports google_busy on a receive worker excluded by the send lease", async () => {
	const { ctx } = await setup();
	const { id } = await queueReceive(ctx);
	await ctx.db.updateTable("job").set({ attempts: 3 }).where("id", "=", id).execute();
	await exclusiveGoogle(ctx, () => googleWorker(ctx).idle());
	expect(await googleStatus(ctx)).toMatchObject({
		last: { created: 1 },
		lastReceive: { jobId: id, error: "busy", reason: "google_busy", failed: 1 },
	});
});

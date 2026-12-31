import { createWriteStream } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { googleCredentials as credentials, googleFixture } from "../../../test/helpers/google.ts";
import { signedInApp, type TestClient } from "../../../test/helpers/http.ts";
import { contact, identity, person, wangDaming } from "../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { held } from "../../../tools/mock-upstream/testkit.ts";
import { googleConflictSchema, googleMergedSchema } from "../../shared/google.ts";
import { newId } from "../../shared/ids.ts";
import { createApiToken } from "../auth/tokens.ts";
import { restoreInstallationBackup, writeInstallationBackup } from "../domain/backup.ts";
import { archivePerson } from "../domain/lifecycle.ts";
import { mergePeople, undoMergePeople } from "../domain/merge.ts";
import { savePerson } from "../domain/people.ts";
import { loadPersonDetails } from "../domain/people-read.ts";
import { answerReviewItem } from "../domain/review-actions.ts";
import * as settings from "../domain/settings.ts";
import { readSetting, writeSetting } from "../domain/settings.ts";
import { bulkTag, createTag, deleteTag, mergeTags, updateTag } from "../domain/tags.ts";
import { getJob } from "../jobs/queue.ts";
import { cancelSend, dailySend, googleStatus, googleWorker, queueSend } from "./jobs.ts";
import { compare, googlePerson, reviewData } from "./mapping.ts";
import { peopleApi } from "./people.ts";
import { startOverGoogle } from "./sync.ts";

describe("Google Contacts", () => {
	let runtime: TestRuntime;
	let client: TestClient;
	let clock = Date.now();
	const mock = googleFixture({
		clock: () => clock,
		publicUrl: "http://localhost/",
		restoreMocks: true,
	});
	const post = { method: "POST" };
	const start = { ...post, body: JSON.stringify(credentials) };
	const control = () => mock().control;
	const calls = (path: string) => control().requests.filter((r) => r.path.endsWith(path));
	const status = () => googleStatus(runtime.ctx);
	async function heldCall(name: string, path: string) {
		await held(control(), name);
		expect(calls(path).at(-1)?.hold).toBe(name);
	}
	beforeEach(() => {
		({ runtime, client } = mock());
	});
	const authorization = (reuse = false) => mock().authorizationPath(reuse);
	async function connect() {
		const callback = await mock().connectPath();
		expect(await status()).toMatchObject({ connected: true, configured: true });
		return callback;
	}
	async function send() {
		const { id } = await queueSend(runtime.ctx);
		await googleWorker(runtime.ctx).idle();
		const job = await getJob(runtime.ctx.db, id);
		expect(job.status, job.lastError).toBe("done");
		return (await status()).last;
	}
	async function seed(count = 1) {
		const { ctx } = runtime;
		await savePerson(ctx, null, { edit: person({ latin: "First" }), baseUpdatedAt: null }, "owner");
		if (count === 1) return;
		const row = await ctx.db.selectFrom("person").selectAll().executeTakeFirstOrThrow();
		await ctx.db
			.insertInto("person")
			.values(
				Array.from({ length: count - 1 }, (_, i) => ({
					...row,
					id: newId(),
					name_latin: `Contact ${i}`,
				})),
			)
			.execute();
	}
	it("binds single-use PKCE state to the session for ten minutes and rejects a bad verifier", async () => {
		const callback = await authorization();
		expect((await client.request(`${callback}x`)).status).toBe(400);
		expect((await (await signedInApp(runtime)).request(callback)).status).toBe(400);
		clock += 600000;
		expect((await client.request(callback)).status).toBe(400);
		const bad = await authorization();
		for (const grant of control().google.codes.values()) grant.challenge = "invalid";
		expect((await client.request(bad)).status).toBe(502);
		expect((await client.request(bad)).status).toBe(400);
		const used = await connect();
		expect((await client.request(used)).status).toBe(400);
		expect((await status()).email).toBe("me@example.com");
	});
	it.each(["missing scope", "missing email", "unverified email", "invalid email"])(
		"revokes a refused grant with %s and explains Data Access",
		async (problem) => {
			const callback = await authorization();
			for (const grant of control().google.codes.values()) {
				if (problem === "missing scope") grant.scopes = ["openid"];
				if (problem === "missing email") delete grant.email;
				if (problem === "unverified email") grant.verified = false;
				if (problem === "invalid email") grant.email = "invalid";
			}
			const response = await client.request(callback);
			expect(response.status).toBe(409);
			expect(await response.text()).toContain("email scope under Data Access");
			expect(await status()).toMatchObject({ connected: false, email: null });
			expect(control().google.revoked).toHaveLength(1);
			expect(control().google.refresh.size).toBe(0);
		},
	);
	it("still explains Data Access when revocation fails", async () => {
		control().google.emailVerified = false;
		const callback = await authorization();
		control().enqueue({}, { status: 400 });
		const response = await client.request(callback);
		expect(response.status).toBe(409);
		expect(await response.text()).toContain("email scope under Data Access");
		expect(calls("/revoke")).toHaveLength(1);
		expect((await status()).connected).toBe(false);
	});
	it("requires a public URL and an owner session for connections and sends, permits read status", async () => {
		runtime.config.publicUrl = null;
		expect((await client.request("/api/google/start", start)).status).toBe(409);
		expect((await status()).redirectUri).toBeNull();
		for (const scope of ["read", "write"] as const) {
			const { token } = await createApiToken(runtime.ctx.db, new Date().toISOString(), {
				scope,
				name: scope,
			});
			const headers = { authorization: `Bearer ${token}` };
			expect((await client.anonymous("/api/google/status", { headers })).status).toBe(200);
			for (const path of ["start", "send", "cancel", "disconnect", "start-over"])
				expect((await client.anonymous(`/api/google/${path}`, { ...start, headers })).status).toBe(
					403,
				);
		}
	});
	it("stores only encrypted credentials, reads the verified ID token email and disconnects despite failed revocation", async () => {
		await connect();
		expect((await status()).email).toBe("me@example.com");
		const stored = JSON.stringify(await runtime.ctx.db.selectFrom("setting").selectAll().execute());
		const view = await (await client.request("/api/google/status")).text();
		for (const value of [...Object.values(credentials), ...control().google.refresh.keys()]) {
			expect(stored).not.toContain(value);
			expect(view).not.toContain(value);
		}
		control().enqueue({ status: 400 });
		expect(await (await client.request("/api/google/disconnect", post)).json()).toEqual({
			revoked: false,
		});
		expect(await status()).toMatchObject({ connected: false, email: null });
		expect((await readSetting(runtime.ctx.db, "googleAuth")).refreshEncrypted).toBeNull();
	});
	it("redacts credentials echoed in token and People request errors", async () => {
		const callback = await authorization();
		const requests = vi.spyOn(globalThis, "fetch");
		// A transport error's short name can appear in retry details.
		const echoForm = (...keys: string[]) =>
			requests.mockImplementationOnce(async (_url, init) => {
				const form = new URLSearchParams(String(init?.body));
				const name = keys.map((key) => form.get(key)).join(".");
				throw Object.assign(new Error(), { name });
			});
		echoForm("client_secret", "code", "code_verifier");
		expect(await (await client.request(callback)).json()).toMatchObject({
			error: { details: { error: "[redacted].[redacted].[redacted]" } },
		});
		await connect();
		const api = peopleApi(runtime.ctx);
		echoForm("client_secret", "refresh_token");
		await expect(api.authenticate()).rejects.toMatchObject({
			details: { error: "[redacted].[redacted]" },
		});
		await api.authenticate();
		requests.mockImplementationOnce(async (_url, init) => {
			const name = new Headers(init?.headers).get("authorization")?.slice(7);
			throw Object.assign(new Error(), { name });
		});
		await expect(api.get(["people/c1"])).rejects.toMatchObject({
			details: { error: "[redacted]" },
		});
	});
	it("refreshes once on 401, retries quota and server errors and stops on client errors", async () => {
		await connect();
		const api = peopleApi(runtime.ctx);
		control().enqueue(
			{},
			{ status: 401 },
			{},
			{ status: 429, retryAfterSeconds: 0 },
			{ status: 503, retryAfterSeconds: 0 },
		);
		await api.get(["people/c1"]);
		expect(calls("/token")).toHaveLength(3);
		expect(calls("batchGet")).toHaveLength(4);
		for (const status of [400, 403, 404]) {
			control().enqueue({ status });
			await expect(api.get(["people/c1"])).rejects.toMatchObject({
				details: { status, attempts: 1 },
			});
		}
		control().enqueue({ status: 401 }, {}, { status: 401 });
		await expect(api.get(["people/c1"])).rejects.toMatchObject({ details: { status: 401 } });
		expect(calls("/token")).toHaveLength(4);
	});
	it("requires reconnect after invalid_grant and records a failed run", async () => {
		await connect();
		await seed();
		control().enqueue({ status: 400 });
		expect(await send()).toMatchObject({ failed: 1, error: "not_configured" });
		expect(await status()).toMatchObject({ connected: false, reconnect: true, pending: 0 });
		expect((await client.request(await authorization(true))).status).toBe(302);
		expect(await send()).toMatchObject({ created: 1 });
	});
	it.each([503, 401])(
		"never repeats a create after HTTP %i and keeps only uncertain creates pending",
		async (code) => {
			await connect();
			await seed();
			control().enqueue({}, {}, { status: code, retryAfterSeconds: 0 });
			expect(await send()).toMatchObject({ failed: 1, httpStatus: code });
			expect(calls("batchCreateContacts")).toHaveLength(1);
			if (code === 401) {
				expect(await status()).toMatchObject({ pending: 0, linkEmail: null });
				await expect(queueSend(runtime.ctx)).resolves.toMatchObject({ created: true });
			} else {
				expect(await status()).toMatchObject({ pending: 1, linkEmail: "me@example.com" });
				await expect(queueSend(runtime.ctx)).rejects.toMatchObject({ code: "conflict" });
			}
		},
	);
	it("retries a create Google refused with 429", async () => {
		await connect();
		await seed();
		control().enqueue({}, {}, { status: 429, retryAfterSeconds: 0 });
		expect(await send()).toMatchObject({ created: 1, failed: 0 });
		expect(calls("batchCreateContacts")).toHaveLength(2);
		expect((await status()).pending).toBe(0);
	});
	const firstLink = () =>
		runtime.ctx.db.selectFrom("google_link").selectAll().executeTakeFirstOrThrow();
	const question = () =>
		runtime.ctx.db
			.selectFrom("review_item")
			.selectAll()
			.where("kind", "=", "google_conflict")
			.executeTakeFirstOrThrow();
	it("keeps links after invalid_grant and reconnecting the same account", async () => {
		await connect();
		await seed();
		await send();
		const original = await firstLink();
		await runtime.ctx.db.updateTable("person").set({ note: "changed" }).execute();
		control().enqueue({ status: 400 });
		expect(await send()).toMatchObject({ error: "not_configured" });
		expect(await status()).toMatchObject({
			email: null,
			linkEmail: "me@example.com",
			reconnect: true,
		});
		expect((await client.request(await authorization(true))).status).toBe(302);
		expect(await send()).toMatchObject({ created: 0, updated: 1 });
		expect((await firstLink()).resource_name).toBe(original.resource_name);
	});
	it("blocks daily, manual, queued and Review writes to a different account until confirmed start over", async () => {
		await connect();
		await seed(2);
		await send();
		const { ctx } = runtime;
		const original = await firstLink();
		control().google.edit(original.resource_name, {
			biographies: [{ value: "remote" }],
			phoneNumbers: [{ value: "123" }],
		});
		await ctx.db.updateTable("person").set({ note: "new" }).execute();
		expect(await send()).toMatchObject({ conflicts: 1 });
		const row = await question();
		const payload = googleConflictSchema.parse(JSON.parse(row.payload_json));
		const queued = await queueSend(ctx);
		await client.request("/api/google/disconnect", post);
		const linkEmail = "me@example.com",
			email = "second@example.com";
		expect(await status()).toMatchObject({ email: null, linkEmail });
		control().google.email = email;
		await connect();
		expect(await status()).toMatchObject({ email, linkEmail, accountMismatch: true });
		const before = control().requests.length;
		await googleWorker(ctx).idle();
		expect((await getJob(ctx.db, queued.id)).status).toBe("failed");
		await writeSetting(ctx.db, ctx.now().toISOString(), "googleOptions", {
			daily: true,
			tagIds: null,
		});
		clock += 86400000;
		await dailySend(ctx);
		expect((await status()).active).toBe(false);
		await expect(queueSend(ctx)).rejects.toMatchObject({ code: "conflict" });
		await expect(
			answerReviewItem(
				ctx,
				row.id,
				{
					action: "google_conflict",
					decision: "send_mine",
					etag: payload.etag,
					hash: payload.hash,
				},
				"owner",
			),
		).rejects.toMatchObject({ code: "conflict" });
		expect(control().requests).toHaveLength(before);
		await writeSetting(ctx.db, ctx.now().toISOString(), "googleRun", {
			...(await readSetting(ctx.db, "googleRun")),
			pending: 1,
		});
		expect((await client.request("/api/google/send?retry=confirmed", post)).status).toBe(409);
		const reset = (confirmed: boolean, account = email) =>
			client.request("/api/google/start-over", {
				...post,
				body: JSON.stringify({ email: account, linkEmail, confirmed }),
			});
		expect((await reset(false)).status).toBe(400);
		expect((await reset(true, "stale@example.com")).status).toBe(409);
		expect(await status()).toMatchObject({ conflicts: 1, pending: 1 });
		expect((await reset(true)).status).toBe(204);
		expect((await question()).status).toBe("dismissed");
		expect(await ctx.db.selectFrom("google_link").selectAll().execute()).toEqual([]);
		expect(await status()).toMatchObject({ accountMismatch: false, pending: 0, conflicts: 0 });
		expect(await send()).toMatchObject({ created: 2, updated: 0 });
		expect((await status()).linkEmail).toBe(email);
		expect(control().google.contacts.size).toBe(4);
		expect(control().google.contacts.get(original.resource_name)).toMatchObject({
			phoneNumbers: [{ value: "123" }],
		});
	});
	it("batches 201 creates and updates sequentially, skips unchanged people and reports progress", async () => {
		await connect();
		await seed(201);
		const events: number[] = [];
		runtime.ctx.events.subscribe((e) => {
			if (e.type === "google") events.push(e.processed);
		});
		expect(await send()).toMatchObject({ created: 201, failed: 0 });
		expect(calls("batchCreateContacts")).toHaveLength(2);
		expect(events).toContain(200);
		await runtime.ctx.db.updateTable("person").set({ note: "Changed" }).execute();
		expect(await send()).toMatchObject({ updated: 201, failed: 0 });
		expect(calls("batchUpdateContacts")).toHaveLength(2);
		expect(await send()).toMatchObject({ unchanged: 201 });
		// Unchanged links are still checked for deletions.
		expect(calls("batchGet")).toHaveLength(4);
		expect(calls("batchUpdateContacts")).toHaveLength(2);
		expect(control().google.contacts.size).toBe(201);
	});
	const membership = (contactGroupResourceName: string) => ({
		contactGroupMembership: { contactGroupResourceName },
	});
	const star = membership("contactGroups/starred");
	const myContacts = membership("contactGroups/myContacts");
	const userGroups = () =>
		[...control().google.groups.values()].filter((g) => g.groupType === "USER_CONTACT_GROUP");
	const groupWrites = () =>
		control().requests.filter((r) => r.method === "PUT" && r.path.startsWith("/v1/contactGroups/"));
	const marker = (value: string) => ({ key: "myNetworkTag", value });
	const other = { key: "other", value: "keep" };
	async function tagEveryone(name: string, category: "industry" | "region" = "industry") {
		const { ctx } = runtime;
		const ids = (await ctx.db.selectFrom("person").select("id").execute()).map((p) => p.id);
		return (await bulkTag(ctx, ids, { name, category }, "add", "owner")).tag;
	}
	it("renames one marked group without resending contacts or conflicting with a star", async () => {
		await connect();
		await seed(2);
		const tag = await tagEveryone("North");
		expect(await send()).toMatchObject({ created: 2 });
		const google = control().google;
		const [group] = userGroups();
		if (!group) throw new Error("Missing Google label");
		expect(group.clientData).toEqual([marker(tag.id)]);
		group.clientData.push(other);
		const { resource_name, person_id } = await firstLink();
		const label = membership(group.resourceName);
		google.edit(resource_name, { memberships: [star, label, myContacts] });
		await updateTag(runtime.ctx, tag.id, { ...tag, base: tag, name: "South" }, "owner");
		expect(await send()).toMatchObject({ unchanged: 2, updated: 0, conflicts: 0 });
		expect(groupWrites()).toHaveLength(1);
		expect(calls("batchUpdateContacts")).toHaveLength(0);
		expect(userGroups()).toEqual([
			{ ...group, name: "South", clientData: [marker(tag.id), other] },
		]);
		for (const contact of google.contacts.values())
			expect(contact.memberships).toContainEqual(label);
		// An unrelated edit sends back the original membership order.
		await runtime.ctx.db
			.updateTable("person")
			.set({ note: "edited" })
			.where("id", "=", person_id)
			.execute();
		expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
		expect(google.contacts.get(resource_name)?.memberships).toEqual([star, label, myContacts]);
		expect(groupWrites()).toHaveLength(1);
	});
	it("renames and re-marks one group in a single send with the etag Google returned", async () => {
		await connect();
		await seed();
		const tag = await tagEveryone("Before");
		await send();
		const [group] = userGroups();
		if (!group) throw new Error("Missing Google label");
		const { resourceName } = group;
		// Another category's tag takes the new name before any send gives it a label.
		const region = await tagEveryone("After", "region");
		await updateTag(runtime.ctx, tag.id, { ...tag, base: tag, name: "After" }, "owner");
		expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
		expect(groupWrites()).toHaveLength(2);
		expect(userGroups()).toMatchObject([
			{ resourceName, name: "After", clientData: [tag.id, region.id].sort().map(marker) },
		]);
		for (const contact of control().google.contacts.values())
			expect(contact.memberships).toEqual([myContacts, membership(resourceName)]);
	});
	it("removes deleted and merged tags from linked contacts while keeping empty groups", async () => {
		await connect();
		await seed(2);
		const { ctx } = runtime;
		const deleted = await tagEveryone("Old");
		const merged = await tagEveryone("Source");
		const kept = await createTag(ctx, { name: "Target", category: "industry" }, "owner");
		await send();
		const google = control().google;
		const labels = userGroups();
		expect(labels).toHaveLength(2);
		const personal = membership(google.addGroup("Personal").resourceName);
		for (const name of google.contacts.keys()) {
			google.edit(name, {
				memberships: [myContacts, ...labels.map((g) => membership(g.resourceName)), star, personal],
			});
		}
		await deleteTag(ctx, deleted.id, "owner");
		await mergeTags(ctx, kept.id, merged.id, "owner");
		expect(await send()).toMatchObject({ updated: 2, conflicts: 0 });
		const target = userGroups().find((g) => g.name === kept.name);
		if (!target) throw new Error("Missing merge target");
		expect(target.clientData).toEqual([marker(kept.id)]);
		for (const contact of google.contacts.values())
			expect(contact.memberships).toEqual([
				myContacts,
				membership(target.resourceName),
				star,
				personal,
			]);
		for (const group of labels) expect(google.groups.get(group.resourceName)).toEqual(group);
	});
	it("adopts matching unmarked and orphaned groups without changing unrelated client data", async () => {
		await connect();
		await seed();
		const a = await tagEveryone("Adopt");
		const b = await tagEveryone("Restored");
		const google = control().google;
		const adopt = google.addGroup(a.name, [other, other]);
		const restored = google.addGroup(b.name, [marker(newId()), other]);
		const untouched = google.addGroup("Private", [other]);
		expect(await send()).toMatchObject({ created: 1 });
		expect(adopt.clientData).toEqual([other, other, marker(a.id)]);
		expect(restored.clientData).toEqual([other, marker(b.id)]);
		expect(untouched.clientData).toEqual([other]);
		expect(userGroups()).toHaveLength(3);
		expect(await send()).toMatchObject({ unchanged: 1 });
		expect(
			groupWrites()
				.map((r) => r.path)
				.sort(),
		).toEqual([adopt, restored].map((g) => `/v1/${g.resourceName}`).sort());
	});
	it("adopts the 409 target and retires the old group even across a failed contact write", async () => {
		await connect();
		await seed();
		const tag = await tagEveryone("Before");
		await send();
		const google = control().google;
		const [old] = userGroups();
		if (!old) throw new Error("Missing Google label");
		old.clientData.push(other);
		const target = google.addGroup("Taken", [other]);
		await updateTag(runtime.ctx, tag.id, { ...tag, base: tag, name: target.name }, "owner");
		control().enqueue({}, {}, {}, {}, {}, {}, { status: 400 });
		expect(await send()).toMatchObject({ failed: 1, httpStatus: 400 });
		expect(groupWrites().map((r) => r.responseStatus)).toEqual([409, 200, 200]);
		expect(target.clientData).toEqual([other, marker(tag.id)]);
		expect(old.clientData).toEqual([other, marker("retired")]);
		expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
		expect(await send()).toMatchObject({ updated: 0, unchanged: 1 });
		expect(groupWrites()).toHaveLength(3);
		expect(userGroups()).toHaveLength(2);
		expect(google.contacts.get((await firstLink()).resource_name)?.memberships).toEqual([
			myContacts,
			membership(target.resourceName),
		]);
	});
	it("adopts a rename target created after the group list was read", async () => {
		await connect();
		await seed();
		const tag = await tagEveryone("First");
		await send();
		await updateTag(runtime.ctx, tag.id, { ...tag, base: tag, name: "Second" }, "owner");
		control().enqueue({}, {}, { hold: "rename" });
		const running = send();
		await held(control(), "rename");
		expect(groupWrites().at(-1)?.hold).toBe("rename");
		const target = control().google.addGroup("Second", [other]);
		control().release("rename");
		expect(await running).toMatchObject({ updated: 1, conflicts: 0 });
		expect(target.clientData).toEqual([other, marker(tag.id)]);
		expect(control().google.contacts.get((await firstLink()).resource_name)?.memberships).toEqual([
			myContacts,
			membership(target.resourceName),
		]);
	});
	it("adopts an existing label even when no selected person carries that tag", async () => {
		await connect();
		await seed();
		await send();
		const tag = await createTag(runtime.ctx, { name: "Unused", category: "industry" }, "owner");
		const existing = control().google.addGroup(tag.name);
		expect(await send()).toMatchObject({ unchanged: 1 });
		expect(existing.clientData).toEqual([marker(tag.id)]);
		expect(userGroups()).toHaveLength(1);
		expect(calls("batchUpdateContacts")).toHaveLength(0);
	});
	it("changes only the tag ids in the baseline when a replacement tag reuses the same Google group", async () => {
		await connect();
		await seed();
		const original = await tagEveryone("Clients");
		await send();
		const before = await firstLink();
		const [group] = userGroups();
		await deleteTag(runtime.ctx, original.id, "owner");
		const replacement = await tagEveryone(original.name);
		expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
		const after = await firstLink();
		const previous = JSON.parse(before.baseline_json).memberships;
		expect(previous.tagIds).toEqual([original.id]);
		expect(JSON.parse(after.baseline_json).memberships).toEqual({
			...previous,
			tagIds: [replacement.id],
		});
		expect(calls("batchUpdateContacts")).toHaveLength(0);
		expect(userGroups()).toEqual([{ ...group, clientData: [marker(replacement.id)] }]);
	});
	it("honors group field masks, rejects duplicate creates and protects system names", async () => {
		await connect();
		const token = await peopleApi(runtime.ctx).authenticate();
		const request = (path: string, method = "GET", body?: unknown) =>
			fetch(`${mock().url}/v1/contactGroups${path}`, {
				method,
				headers: { authorization: `Bearer ${token}` },
				...(body ? { body: JSON.stringify(body) } : {}),
			});
		const group = control().google.addGroup("Private", [other]);
		const listed = await request("?groupFields=clientData,memberCount,metadata");
		expect(await listed.json()).toEqual({
			contactGroups: [...control().google.groups.values()].map(
				({ resourceName, etag, clientData }) => ({
					resourceName,
					etag,
					clientData,
					memberCount: 0,
					metadata: { deleted: false },
				}),
			),
		});
		expect((await request("", "POST", { contactGroup: { name: group.name } })).status).toBe(409);
		const stale = { resourceName: group.resourceName, etag: "stale", name: "Renamed" };
		expect(
			(await request(`/${group.resourceName.split("/")[1]}`, "PUT", { contactGroup: stale }))
				.status,
		).toBe(400);
		expect(control().google.groups.get(group.resourceName)?.name).toBe("Private");
		for (const name of ["myContacts", "starred"]) {
			const resourceName = `contactGroups/${name}`;
			const etag = control().google.groups.get(resourceName)?.etag;
			const contactGroup = { resourceName, etag, name: "Changed" };
			expect(
				(await request(`/${name}`, "PUT", { contactGroup, updateGroupFields: "name" })).status,
			).toBe(400);
			expect(control().google.groups.get(contactGroup.resourceName)?.name).toBe(name);
		}
	});
	it("shares one Google label across categories until the tag names diverge", async () => {
		await connect();
		await seed();
		const a = await tagEveryone("Shared");
		const b = await tagEveryone("Shared", "region");
		await send();
		expect(userGroups()).toHaveLength(1);
		expect(userGroups()[0]?.clientData).toEqual([marker(a.id), marker(b.id)]);
		await updateTag(runtime.ctx, b.id, { ...b, base: b, name: "West" }, "owner");
		expect(await send()).toMatchObject({ updated: 1 });
		expect(userGroups()).toMatchObject([
			{ name: "Shared", clientData: [marker(a.id)] },
			{ name: "West", clientData: [marker(b.id)] },
		]);
	});
	it("shows label names in Review and removes deleted labels on Send mine", async () => {
		await connect();
		await seed();
		const tag = await tagEveryone("Former");
		await tagEveryone("Current");
		const third = await tagEveryone("Removed by both");
		await send();
		const google = control().google;
		const { resource_name } = await firstLink();
		const keep = google.addGroup("Personal");
		const remaining = userGroups()
			.filter((g) => g.name !== third.name && g !== keep)
			.map((g) => membership(g.resourceName));
		const system = {
			contactGroupMembership: {
				...myContacts.contactGroupMembership,
				contactGroupId: "myContacts",
			},
		};
		google.edit(resource_name, { memberships: [system, ...remaining] });
		await deleteTag(runtime.ctx, third.id, "owner");
		await deleteTag(runtime.ctx, tag.id, "owner");
		expect(await send()).toMatchObject({ conflicts: 1 });
		const row = await question();
		const payload = googleConflictSchema.parse(JSON.parse(row.payload_json));
		expect(payload.mine.labels).toEqual([]);
		expect(payload.google.labels).toEqual(["Former"]);
		google.edit(resource_name, {
			memberships: [star, system, ...remaining, membership(keep.resourceName)],
		});
		await answerReviewItem(
			runtime.ctx,
			row.id,
			{ action: "google_conflict", decision: "send_mine", etag: payload.etag, hash: payload.hash },
			"owner",
		);
		const current = userGroups().find((g) => g.name === "Current");
		if (!current) throw new Error("Missing current label");
		expect(google.contacts.get(resource_name)?.memberships).toEqual([
			system,
			membership(current.resourceName),
			star,
			membership(keep.resourceName),
		]);
	});
	it("preserves stars and Google-only labels, removes old tags and reviews only managed fields", async () => {
		await connect();
		const { ctx } = runtime;
		const saved = await savePerson(ctx, null, { edit: wangDaming(), baseUpdatedAt: null }, "owner");
		await send();
		const google = control().google;
		const { resource_name } = await firstLink();
		const managed = userGroups().map((g) => membership(g.resourceName));
		const keep = [star, membership(google.addGroup("Friends").resourceName)];
		google.edit(resource_name, { memberships: [...managed.reverse(), ...keep] });
		await ctx.db.deleteFrom("person_tag").where("person_id", "=", saved.id).execute();
		expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
		const memberships = [membership("contactGroups/myContacts"), ...keep];
		expect(google.contacts.get(resource_name)?.memberships).toEqual(memberships);
		google.edit(resource_name, { birthdays: [{ date: { month: 1, day: 1 } }] });
		await ctx.db.updateTable("person").set({ note: "one" }).execute();
		expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
		google.edit(resource_name, { phoneNumbers: [{ value: "+886912345678", type: "Office" }] });
		await ctx.db.deleteFrom("contact_point").where("kind", "=", "mobile").execute();
		expect(await send()).toMatchObject({ updated: 0, conflicts: 1 });
		const row = await question();
		const payload = googleConflictSchema.parse(JSON.parse(row.payload_json));
		expect(payload.google).toEqual({
			phones: { entries: [], removed: [{ value: "+886912345678", type: "Office" }] },
		});
		expect(payload.mine.labels).toBeUndefined();
		google.edit(resource_name, { photos: [{ url: "photo" }] });
		await answerReviewItem(
			ctx,
			row.id,
			{ action: "google_conflict", decision: "send_mine", etag: payload.etag, hash: payload.hash },
			"owner",
		);
		expect(google.contacts.get(resource_name)?.memberships).toEqual(memberships);
		google.edit(resource_name, { memberships: [membership("contactGroups/myContacts")] });
		await ctx.db.updateTable("person").set({ note: "three" }).execute();
		expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
		expect((await status()).conflicts).toBe(0);
	});
	it("closes a reverted conflict without writing when both managed copies return to their baselines", async () => {
		await connect();
		await seed();
		await send();
		const { resource_name } = await firstLink();
		control().google.edit(resource_name, { biographies: [{ value: "remote" }] });
		await runtime.ctx.db.updateTable("person").set({ note: "new" }).execute();
		expect(await send()).toMatchObject({ conflicts: 1 });
		const reverted = control().google.edit(resource_name, { biographies: [] });
		await runtime.ctx.db.updateTable("person").set({ note: "" }).execute();
		expect(await send()).toMatchObject({ unchanged: 1, updated: 0, conflicts: 0 });
		expect((await firstLink()).etag).toBe(reverted.person.etag);
		expect((await question()).status).toBe("resolved");
		expect(calls("batchUpdateContacts")).toHaveLength(0);
	});
	it("merges a star added between the preflight read and update", async () => {
		await connect();
		await seed();
		await send();
		const { resource_name } = await firstLink();
		await runtime.ctx.db.updateTable("person").set({ note: "local" }).execute();
		control().enqueue({}, {}, {}, { hold: "update" });
		const running = send();
		await heldCall("update", "batchUpdateContacts");
		const memberships = [
			membership("contactGroups/myContacts"),
			membership("contactGroups/starred"),
		];
		control().google.edit(resource_name, { memberships });
		control().release("update");
		expect(await running).toMatchObject({ updated: 1, conflicts: 0 });
		expect(control().google.contacts.get(resource_name)?.memberships).toEqual(memberships);
	});
	it("counts only rejected updates as failed when the batch also contains a conflict", async () => {
		await connect();
		await seed(2);
		await send();
		const { ctx } = runtime;
		const link = await ctx.db.selectFrom("google_link").selectAll().executeTakeFirstOrThrow();
		control().google.edit(link.resource_name, { biographies: [{ value: "remote" }] });
		await ctx.db.updateTable("person").set({ note: "local" }).execute();
		control().enqueue({}, {}, {}, { status: 400 });
		expect(await send()).toMatchObject({ failed: 1, conflicts: 1, httpStatus: 400 });
		expect(calls("batchUpdateContacts")).toHaveLength(1);
		expect(
			(
				await ctx.db.selectFrom("google_link").select("last_error").orderBy("last_error").execute()
			).map((l) => l.last_error),
		).toEqual(["conflict", "upstream_failed"]);
	});
	it("rechecks a racing update and refuses consent for a stale Google version", async () => {
		await connect();
		await seed();
		await send();
		const { ctx } = runtime;
		const { resource_name } = await ctx.db
			.selectFrom("google_link")
			.selectAll()
			.executeTakeFirstOrThrow();
		await ctx.db.updateTable("person").set({ note: "local edit" }).execute();
		control().enqueue({}, {}, {}, { hold: "update" });
		const running = send();
		await heldCall("update", "batchUpdateContacts");
		control().google.edit(resource_name, { biographies: [{ value: "concurrent" }] });
		control().release("update");
		expect(await running).toMatchObject({ conflicts: 1, updated: 0 });
		const row = await ctx.db
			.selectFrom("review_item")
			.selectAll()
			.where("kind", "=", "google_conflict")
			.executeTakeFirstOrThrow();
		const payload = googleConflictSchema.parse(JSON.parse(row.payload_json));
		expect(payload.google.notes).toBe("concurrent");
		control().google.edit(resource_name, { biographies: [{ value: "changed again" }] });
		await expect(
			answerReviewItem(
				ctx,
				row.id,
				{
					action: "google_conflict",
					decision: "send_mine",
					etag: payload.etag,
					hash: payload.hash,
				},
				"owner",
			),
		).rejects.toMatchObject({ code: "conflict" });
		expect(calls("batchUpdateContacts")).toHaveLength(1);
		const latest = await ctx.db
			.selectFrom("review_item")
			.selectAll()
			.where("id", "=", row.id)
			.executeTakeFirstOrThrow();
		expect(googleConflictSchema.parse(JSON.parse(latest.payload_json)).google.notes).toBe(
			"changed again",
		);
	});
	it("pauses after an uncertain create until the owner confirms retry and revokes on disconnect", async () => {
		await connect();
		await seed();
		control().enqueue({}, {}, { body: "malformed" });
		expect(await send()).toMatchObject({ failed: 1, error: "upstream_failed" });
		expect((await status()).pending).toBe(1);
		expect((await client.request("/api/google/send", post)).status).toBe(409);
		expect((await client.request("/api/google/send?retry=confirmed", post)).status).toBe(202);
		await googleWorker(runtime.ctx).idle();
		expect(await status()).toMatchObject({ pending: 0, last: { created: 1 } });
		expect(await (await client.request("/api/google/disconnect", post)).json()).toEqual({
			revoked: true,
		});
		expect(control().google.refresh.size).toBe(0);
	});
	it.each(["keep_google", "send_mine"] as const)(
		"defers a conflict, then resolves it with %s",
		async (decision) => {
			await connect();
			await seed();
			await send();
			const { ctx } = runtime;
			const { resource_name } = await ctx.db
				.selectFrom("google_link")
				.selectAll()
				.executeTakeFirstOrThrow();
			control().google.edit(resource_name, { biographies: [{ value: "theirs" }] });
			await ctx.db.updateTable("person").set({ note: "mine" }).execute();
			expect(await send()).toMatchObject({ conflicts: 1, updated: 0 });
			const row = await ctx.db
				.selectFrom("review_item")
				.selectAll()
				.where("kind", "=", "google_conflict")
				.executeTakeFirstOrThrow();
			const payload = googleConflictSchema.parse(JSON.parse(row.payload_json));
			expect(payload).toMatchObject({ mine: { notes: "mine" }, google: { notes: "theirs" } });
			const answer = {
				action: "google_conflict",
				decision,
				hash: payload.hash,
				etag: payload.etag,
			} as const;
			await expect(answerReviewItem(ctx, row.id, answer, "token:writer")).rejects.toMatchObject({
				code: "forbidden",
			});
			expect(
				(await answerReviewItem(ctx, row.id, { ...answer, decision: "later" }, "owner")).item
					.status,
			).toBe("open");
			expect((await answerReviewItem(ctx, row.id, answer, "owner")).item.status).toBe("resolved");
			expect(control().google.contacts.get(resource_name)).toMatchObject({
				biographies: [{ value: decision === "keep_google" ? "theirs" : "mine" }],
			});
			expect(await send()).toMatchObject({ unchanged: 1 });
		},
	);
	it("keeps Google's version for a person whose new tag has no Google label yet", async () => {
		await connect();
		await seed();
		await send();
		const { ctx } = runtime;
		const { resource_name } = await firstLink();
		const google = control().google;
		google.edit(resource_name, { biographies: [{ value: "theirs" }] });
		await ctx.db.updateTable("person").set({ note: "mine" }).execute();
		expect(await send()).toMatchObject({ conflicts: 1 });
		const asked = googleConflictSchema.parse(JSON.parse((await question()).payload_json));
		// Tagging after the question changes my version, so the first answer only refreshes it.
		await tagEveryone("Fresh");
		const answer = async (hash: string, etag: string) =>
			answerReviewItem(
				ctx,
				(await question()).id,
				{ action: "google_conflict", decision: "keep_google", etag, hash },
				"owner",
			);
		await expect(answer(asked.hash, asked.etag)).rejects.toMatchObject({ code: "conflict" });
		const refreshed = googleConflictSchema.parse(JSON.parse((await question()).payload_json));
		expect(refreshed.mine).toEqual({ notes: "mine" });
		expect(userGroups().map((g) => g.name)).toEqual([]);
		expect((await answer(refreshed.hash, refreshed.etag)).item.status).toBe("resolved");
		expect(google.contacts.get(resource_name)).toMatchObject({
			biographies: [{ value: "theirs" }],
			memberships: [myContacts],
		});
		expect(userGroups()).toEqual([]);
		// Keep applies to notes only. The new tag still needs to be sent.
		expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
		expect(google.contacts.get(resource_name)).toMatchObject({
			biographies: [{ value: "theirs" }],
			memberships: [myContacts, membership(userGroups()[0]?.resourceName ?? "")],
		});
		expect(await send()).toMatchObject({ unchanged: 1 });
	});
	it("selects any chosen tag, transfers a link on merge and undo, never removes a Google contact", async () => {
		await connect();
		const { ctx } = runtime;
		const save = (edit: ReturnType<typeof person>) =>
			savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
		const first = await save(wangDaming()),
			kept = await save(person({ latin: "Kept" }));
		const tagIds = first.tags.map((tag) => tag.id);
		expect(
			(
				await client.request("/api/google/options", {
					method: "PUT",
					body: JSON.stringify({ tagIds: [], daily: true, base: null }),
				})
			).status,
		).toBe(400);
		expect(
			(
				await client.request("/api/google/options", {
					method: "PUT",
					body: JSON.stringify({ tagIds, daily: false, base: null }),
				})
			).status,
		).toBe(200);
		expect(await send()).toMatchObject({ created: 1 });
		expect(userGroups()).toHaveLength(2);
		await mergePeople(ctx, kept.id, first.id, "owner");
		const linked = async () =>
			(await ctx.db.selectFrom("google_link").selectAll().executeTakeFirstOrThrow()).person_id;
		expect(await linked()).toBe(kept.id);
		await undoMergePeople(ctx, first.id, "owner");
		expect(await linked()).toBe(first.id);
		await archivePerson(ctx, first.id, "owner");
		expect(await send()).toMatchObject({ created: 0, updated: 0, unchanged: 0 });
		expect(
			(await client.request(`/api/people/${first.id}`, { method: "DELETE", body: "{}" })).status,
		).toBe(200);
		expect(control().google.contacts.size).toBe(1);
		expect(await ctx.db.selectFrom("google_link").selectAll().execute()).toEqual([]);
	});
	it("deduplicates daily sends, cancels between batches and resumes after worker shutdown", async () => {
		await connect();
		await seed(201);
		const { ctx } = runtime;
		await dailySend(ctx);
		expect((await status()).active).toBe(false);
		await writeSetting(ctx.db, ctx.now().toISOString(), "googleOptions", {
			daily: true,
			tagIds: null,
		});
		await dailySend(ctx);
		expect((await queueSend(ctx)).created).toBe(false);
		// Daily receive uses three calls before the send authenticates and lists groups.
		control().enqueue({}, {}, {}, {}, {}, { hold: "first-batch" });
		const work = googleWorker(ctx);
		work.start();
		await heldCall("first-batch", "batchCreateContacts");
		await cancelSend(ctx);
		control().release("first-batch");
		await work.idle();
		await work.stop();
		expect((await status()).last).toMatchObject({ cancelled: true, created: 200 });
		await dailySend(ctx);
		expect((await status()).active).toBe(false);
		await ctx.db.updateTable("person").set({ note: "edited" }).execute();
		control().enqueue({}, {}, { hold: "preflight" });
		await queueSend(ctx);
		work.start();
		await heldCall("preflight", "batchGet");
		await work.stop();
		control().release("preflight");
		expect((await status()).active).toBe(true);
		runtime = await runtime.reopen();
		await googleWorker(runtime.ctx).idle();
		expect(control().google.contacts.size).toBe(201);
		expect((await status()).active).toBe(false);
	});
	it.each([true, false])(
		"restores links and clears unreadable Google secrets (same master key %s)",
		async (same) => {
			await connect();
			await seed();
			await send();
			const path = join(runtime.dataDir, "google.zip");
			await writeInstallationBackup(runtime.ctx, createWriteStream(path));
			const target = await createTestRuntime();
			try {
				if (same) target.ctx.masterKey = runtime.ctx.masterKey;
				const report = await restoreInstallationBackup(target.ctx, path);
				expect(report.rows.google_link).toBe(1);
				expect(report.googleCredentialsCleared).toBe(!same);
				expect(await target.ctx.db.selectFrom("google_link").selectAll().execute()).toEqual(
					await runtime.ctx.db.selectFrom("google_link").selectAll().execute(),
				);
				expect(await googleStatus(target.ctx)).toMatchObject({
					configured: same,
					linkEmail: "me@example.com",
					email: same ? "me@example.com" : null,
					connected: same,
					reconnect: !same,
				});
			} finally {
				await target.dispose();
			}
		},
	);
	async function linkedPerson() {
		await connect();
		await savePerson(
			runtime.ctx,
			null,
			{
				edit: person(
					{ local: "王大明", latin: "David Wang" },
					{
						identities: [identity({ latin: "North" }, [{ latin: "Director" }])],
						contacts: [
							contact("phone", "0912345678"),
							contact("email", "David@example.com"),
							contact("address", "Main St"),
							contact("website", "https://example.com"),
						],
					},
				),
				baseUpdatedAt: null,
			},
			"owner",
		);
		await send();
		return (await firstLink()).resource_name;
	}
	const phone = [{ type: "Home", value: "+886922222222" }];
	const changePhone = () =>
		runtime.ctx.db
			.updateTable("contact_point")
			.set({ value: "0933333333", normalized: "+886933333333" })
			.where("kind", "=", "phone")
			.execute();
	async function phoneConflict() {
		const resource = await linkedPerson();
		control().google.edit(resource, { phoneNumbers: phone });
		await changePhone();
		expect(await send()).toMatchObject({ conflicts: 1, updated: 0 });
		const row = await question();
		const payload = googleConflictSchema.parse(JSON.parse(row.payload_json));
		return {
			resource,
			row,
			payload,
			answer: { action: "google_conflict", etag: payload.etag, hash: payload.hash } as const,
		};
	}
	const north = { name: "North", title: "Director", department: "" };
	const east = { name: "East", location: "Taipei" };
	const chair = { ...north, title: "Chair" };
	const promote = () =>
		runtime.ctx.db.updateTable("identity_title").set({ title_latin: "Chair" }).execute();
	const removeRole = () => runtime.ctx.db.deleteFrom("identity").execute();
	const firstPhone = { type: "Home", value: "+886912345678" };
	const thirdPhone = { type: "Home", value: "+886933333333" };
	const editType = (label: string) =>
		runtime.ctx.db
			.updateTable("contact_point")
			.set({ label })
			.where("kind", "=", "phone")
			.execute();
	async function answerConflict(decision: "send_mine" | "keep_google") {
		const row = await question();
		expect(row.status).toBe("open");
		const payload = googleConflictSchema.parse(JSON.parse(row.payload_json));
		const { hash, etag } = payload;
		await answerReviewItem(
			runtime.ctx,
			row.id,
			{ action: "google_conflict", decision, hash, etag },
			"owner",
		);
		expect((await status()).conflicts).toBe(0);
		return payload;
	}
	// Establish a reviewed Google copy before testing a subsequent local edit.
	// A separate draft note makes Keep Google's available without changing the field under test.
	async function keepGoogleDetails() {
		const { db } = runtime.ctx;
		const before = await firstLink();
		await db.updateTable("person").set({ note: "Draft" }).execute();
		expect(await send()).toMatchObject({ conflicts: 1, updated: 0, unchanged: 0 });
		expect(await firstLink()).toEqual(before);
		expect((await answerConflict("keep_google")).received).toBeDefined();
		await db.updateTable("person").set({ note: "" }).execute();
	}
	async function replaceBaseline(baseline: unknown) {
		await runtime.ctx.db
			.updateTable("google_link")
			.set({ baseline_json: JSON.stringify(baseline) })
			.execute();
	}
	describe("entry identity", () => {
		const vp = { ...north, title: "VP" };
		const taipei = { ...vp, location: "Taipei" };
		const south = { ...north, name: "South" };
		const bilingual = { ...north, name: "北方 North" };
		const writes = () => calls("batchUpdateContacts").length;
		const saved = async () => JSON.parse((await firstLink()).baseline_json);
		async function link(
			edit = person(
				{ latin: "David" },
				{
					identities: [identity({ latin: "North", local: "北方" }, [{ latin: "Director" }])],
				},
			),
		) {
			await connect();
			await savePerson(runtime.ctx, null, { edit, baseUpdatedAt: null }, "owner");
			expect(await send()).toMatchObject({ created: 1, failed: 0 });
			return (await firstLink()).resource_name;
		}
		const remote = (resource: string) => control().google.contacts.get(resource);
		const sales = () =>
			runtime.ctx.db.updateTable("identity").set({ department_latin: "Sales" }).execute();
		async function english() {
			const { db, now } = runtime.ctx;
			await writeSetting(db, now().toISOString(), "preferences", {
				...(await readSetting(db, "preferences")),
				language: "en",
			});
		}
		async function checkSend(updates: number, conflicts = 0) {
			const count = writes();
			expect(await send()).toMatchObject({
				failed: 0,
				conflicts,
				...(conflicts ? { updated: 0 } : {}),
			});
			expect(writes() - count).toBe(updates);
			expect((await status()).conflicts).toBe(conflicts);
		}
		async function review(
			mine: unknown,
			google: unknown,
			decision: "keep_google" | "send_mine" = "send_mine",
			attempts = decision === "keep_google" ? 0 : 1,
		) {
			const count = writes();
			const payload = await answerConflict(decision);
			expect(payload.mine).toEqual(mine);
			expect(payload.google).toEqual(google);
			expect(writes() - count).toBe(attempts);
		}
		const title = (title: string, name = "North") => ({
			organization: { entries: [{ name, title }] },
		});
		const addition = (name: string, title = "Chair") => ({
			organization: { entries: [], added: [{ name, title }] },
		});
		const empty = { organization: { entries: [] } };
		it("keeps the agreed name and title after losing a language rewrite", async () => {
			const resource = await link();
			await english();
			control().google.loseNextUpdate = "500";
			await checkSend(2);
			const name = "North 北方";
			expect(remote(resource)?.organizations).toEqual([{ ...north, name }]);
			expect((await saved()).organizations.carried).toEqual({ 0: { ...north, name } });
			await sales();
			await checkSend(1);
			expect(remote(resource)?.organizations).toEqual([{ ...north, name, department: "Sales" }]);
			await promote();
			await checkSend(1);
			expect(remote(resource)?.organizations).toEqual([{ ...chair, name, department: "Sales" }]);
		});
		// The job ends after Google committed the write, so the link keeps its previous agreement.
		async function loseTheJob(updates: number) {
			const { baseline_json, etag } = await firstLink();
			await checkSend(updates);
			await runtime.ctx.db.updateTable("google_link").set({ baseline_json, etag }).execute();
		}
		it("agrees on a language rewrite Google kept after losing the whole job", async () => {
			const resource = await link();
			await english();
			await loseTheJob(1);
			const name = "North 北方";
			expect(remote(resource)?.organizations).toEqual([{ ...north, name }]);
			await checkSend(0);
			expect((await saved()).organizations.carried).toEqual({ 0: { ...north, name } });
			await sales();
			await checkSend(1);
			expect(remote(resource)?.organizations).toEqual([{ ...north, name, department: "Sales" }]);
			await promote();
			await checkSend(1);
			expect(remote(resource)?.organizations).toEqual([{ ...chair, name, department: "Sales" }]);
		});
		it("agrees on a bilingual title Google kept after losing the whole job", async () => {
			const resource = await link(
				person(
					{ latin: "David" },
					{ identities: [identity({ latin: "North" }, [{ latin: "Director", local: "董事" }])] },
				),
			);
			expect(remote(resource)?.organizations).toEqual([{ ...north, title: "董事 Director" }]);
			await english();
			await loseTheJob(1);
			expect(remote(resource)?.organizations).toEqual([{ ...north, title: "Director 董事" }]);
			await checkSend(0);
			await promote();
			await checkSend(1);
			expect(remote(resource)?.organizations).toEqual([{ ...north, title: "Chair 董事" }]);
		});
		it("finds its rewritten role beside a same-name role after losing the whole job", async () => {
			const resource = await link();
			const advisor = { ...bilingual, title: "Advisor" };
			control().google.edit(resource, { organizations: [bilingual, advisor] });
			await keepGoogleDetails();
			await english();
			await loseTheJob(1);
			const rewritten = [{ ...north, name: "North 北方" }, advisor];
			expect(remote(resource)?.organizations).toEqual(rewritten);
			await checkSend(0);
			expect(remote(resource)?.organizations).toEqual(rewritten);
		});
		it("agrees on a language rewrite that Google returns without its empty parts", async () => {
			// The People API leaves empty strings out of the JSON it returns.
			const google = control().google;
			const edit = google.edit.bind(google);
			const filled = (rows: unknown) =>
				Array.isArray(rows)
					? rows.map((row: Record<string, unknown>) =>
							Object.fromEntries(Object.entries(row).filter(([, part]) => part !== "")),
						)
					: rows;
			vi.spyOn(google, "edit").mockImplementation((resourceName, fields) =>
				edit(
					resourceName,
					Object.fromEntries(Object.entries(fields).map(([key, rows]) => [key, filled(rows)])),
				),
			);
			const resource = await link();
			await english();
			google.loseNextUpdate = "500";
			await checkSend(2);
			const name = "North 北方";
			expect(remote(resource)?.organizations).toEqual([{ name, title: "Director" }]);
			expect((await saved()).organizations.carried).toEqual({ 0: { ...north, name } });
			await sales();
			await checkSend(1);
			expect(remote(resource)?.organizations).toEqual([
				{ name, title: "Director", department: "Sales" },
			]);
		});
		it("leaves a group rename pending when keeping Google's role", async () => {
			const resource = await linkedPerson();
			const tag = await tagEveryone("Before");
			await checkSend(1);
			control().google.edit(resource, { organizations: [vp] });
			await promote();
			await checkSend(0, 1);
			await runtime.ctx.db
				.updateTable("tag")
				.set({ name: "Later" })
				.where("id", "=", tag.id)
				.execute();
			await expect(answerConflict("keep_google")).rejects.toMatchObject({ code: "conflict" });
			await review(title("Chair"), title("VP"), "keep_google");
			expect(remote(resource)?.organizations).toEqual([vp]);
			expect(userGroups().map((group) => group.name)).toEqual(["Before"]);
			expect(groupWrites()).toEqual([]);
			await checkSend(0);
			expect(userGroups().map((group) => group.name)).toEqual(["Later"]);
		});
		it("asks before deleting a role whose title changed in Google", async () => {
			const resource = await linkedPerson();
			control().google.edit(resource, { organizations: [vp, east] });
			await removeRole();
			await checkSend(0, 1);
			await review(empty, {
				organization: { entries: [], removed: [{ name: "North", title: "VP" }] },
			});
			expect(remote(resource)?.organizations).toEqual([east]);
		});
		it("preserves a matching title edit and a different Google department without writing", async () => {
			const resource = await linkedPerson();
			const row = { ...chair, department: "Research" };
			control().google.edit(resource, { organizations: [row] });
			await promote();
			await checkSend(0, 1);
			expect(remote(resource)?.organizations).toEqual([row]);
			expect((await saved()).organizations.carried).toEqual({ 0: north });
			await answerConflict("keep_google");
			await sales();
			await checkSend(1);
			expect(remote(resource)?.organizations).toEqual([{ ...chair, department: "Sales" }]);
		});
		it("keeps a declined job change separate from subsequent edits to the new role", async () => {
			const resource = await linkedPerson();
			control().google.edit(resource, { organizations: [vp] });
			await runtime.ctx.db.updateTable("organization").set({ name_latin: "South" }).execute();
			await checkSend(0, 1);
			await review(
				addition("South", "Director"),
				{ organization: { entries: [], removed: [{ name: "North", title: "VP" }] } },
				"keep_google",
			);
			expect((await saved()).organizations.carried).toEqual({ 0: vp });
			expect(remote(resource)?.organizations).toEqual([vp]);
			await checkSend(0);
			await promote();
			await checkSend(0, 1);
			await review(addition("South"), empty);
			expect(remote(resource)?.organizations).toEqual([{ ...south, title: "Chair" }, vp]);
		});
		it("binds consent to the rows shown even when both complete copies are identical across plans", async () => {
			const resource = await linkedPerson();
			control().google.edit(resource, { organizations: [vp] });
			await promote();
			await checkSend(0, 1);
			const { ctx } = runtime;
			const link = await firstLink();
			const api = peopleApi(ctx);
			const groups = await api.labels();
			const copy = (await api.get([resource])).get(resource);
			const [person] = await loadPersonDetails(ctx.db, [link.person_id]);
			if (!person || !copy) throw new Error("Missing linked person");
			const mapped = googlePerson(person, "zh-TW");
			const plan = compare(mapped, copy, groups, link.baseline_json, "TW");
			const original = reviewData(mapped, copy, groups, plan);
			expect(original.mine).toEqual(title("Chair"));
			expect(original.google).toEqual(title("VP"));
			// Hold both complete copies fixed and change just the interpretation.
			plan.pairs.set("organizations", [
				{ found: vp, next: undefined },
				{ found: undefined, next: chair },
			]);
			const split = reviewData(mapped, copy, groups, plan);
			expect(split.hash).not.toBe(original.hash);
			expect(split.mine).toEqual(addition("North"));
			expect(split.google).toEqual({
				organization: { entries: [], removed: [{ name: "North", title: "VP" }] },
			});
			await expect(
				answerReviewItem(
					ctx,
					(await question()).id,
					{
						action: "google_conflict",
						decision: "send_mine",
						hash: split.hash,
						etag: original.etag,
					},
					"owner",
				),
			).rejects.toMatchObject({ code: "conflict" });
			expect(writes()).toBe(0);
			expect(remote(resource)?.organizations).toEqual([vp]);
			await review(title("Chair"), title("VP"));
		});
		it("records both primary entries when creating a contact", async () => {
			const resource = await link(
				person(
					{ latin: "David" },
					{ nickname: "Dave", identities: [identity({ latin: "North" }, [{ latin: "Director" }])] },
				),
			);
			const baseline = await saved();
			expect(baseline.organizations.carried).toEqual({ 0: north });
			expect(baseline.nicknames.carried).toEqual({ 0: { value: "Dave" } });
			expect(remote(resource)?.organizations).toEqual([north]);
			expect(remote(resource)?.nicknames).toEqual([{ value: "Dave" }]);
			await checkSend(0);
		});
		it("reviews just the disputed title and retains the location on Send mine", async () => {
			const resource = await linkedPerson();
			control().google.edit(resource, { organizations: [taipei] });
			await promote();
			await checkSend(0, 1);
			expect(remote(resource)?.organizations).toEqual([taipei]);
			await review(title("Chair"), title("VP"));
			expect(remote(resource)?.organizations).toEqual([{ ...chair, location: "Taipei" }]);
			expect((await saved()).organizations.carried).toEqual({ 0: chair });
		});
		it("remembers a kept Google title when sending a department", async () => {
			const resource = await linkedPerson();
			control().google.edit(resource, { organizations: [taipei] });
			await promote();
			await checkSend(0, 1);
			await review(title("Chair"), title("VP"), "keep_google");
			expect(remote(resource)?.organizations).toEqual([taipei]);
			expect((await saved()).organizations.carried).toEqual({ 0: vp });
			await sales();
			await checkSend(1);
			expect(remote(resource)?.organizations).toEqual([{ ...taipei, department: "Sales" }]);
		});
		it("holds a department until the owner reviews the disputed title", async () => {
			const resource = await linkedPerson();
			control().google.edit(resource, { organizations: [vp] });
			await sales();
			await checkSend(0, 1);
			expect(remote(resource)?.organizations).toEqual([vp]);
			expect((await saved()).organizations.carried).toEqual({ 0: north });
			await runtime.ctx.db.updateTable("identity_title").set({ title_latin: "CEO" }).execute();
			expect(await send()).toMatchObject({ skipped: 1 });
			await expect(answerConflict("send_mine")).rejects.toMatchObject({ code: "conflict" });
			await answerConflict("send_mine");
			expect(remote(resource)?.organizations).toEqual([
				{ ...north, title: "CEO", department: "Sales" },
			]);
		});
		it.each([true, false])(
			"reviews an edited bilingual title (switch language %s)",
			async (switched) => {
				const resource = await link();
				expect(remote(resource)?.organizations).toEqual([bilingual]);
				const name = switched ? "North 北方" : bilingual.name;
				if (switched) {
					await english();
					await checkSend(1);
				}
				control().google.edit(resource, { organizations: [{ ...vp, name }] });
				expect(remote(resource)?.organizations).toEqual([{ ...vp, name }]);
				await promote();
				await checkSend(0, 1);
				await review(title("Chair", name), title("VP", name));
				expect(remote(resource)?.organizations).toEqual([{ ...chair, name }]);
			},
		);
		it.each([true, false])(
			"reviews a missing bilingual role (switch language %s)",
			async (switched) => {
				const resource = await link();
				const name = switched ? "North 北方" : bilingual.name;
				if (switched) {
					await english();
					await checkSend(1);
				}
				control().google.edit(resource, { organizations: [east] });
				await promote();
				await checkSend(0, 1);
				expect(remote(resource)?.organizations).toEqual([east]);
				await review(addition(name), empty);
				expect(remote(resource)?.organizations).toEqual([{ ...chair, name }, east]);
			},
		);
		it.each([
			{ reason: "a rename", rows: [{ ...north, name: "North Ltd" }] },
			{ reason: "two unrelated jobs", rows: [east, south] },
			{ reason: "ambiguous same-name roles", rows: [vp, { ...north, department: "Sales" }] },
		])("adds a missing role first after $reason in Google", async ({ rows }) => {
			const resource = await linkedPerson();
			control().google.edit(resource, { organizations: rows });
			await promote();
			await checkSend(0, 1);
			expect(remote(resource)?.organizations).toEqual(rows);
			await review(addition("North"), empty);
			expect(remote(resource)?.organizations).toEqual([chair, ...rows]);
		});
		it("prefers the agreed role when two organizations have the same name", async () => {
			const resource = await linkedPerson();
			control().google.edit(resource, { organizations: [vp, north] });
			await keepGoogleDetails();
			await promote();
			await checkSend(1);
			expect(remote(resource)?.organizations).toEqual([vp, chair]);
		});
		it("matches normalized organization names and keeps Google's spelling", async () => {
			const resource = await link();
			const role = { ...north, name: "  北方    NORTH  ", location: "Taipei" };
			control().google.edit(resource, { organizations: [role] });
			await keepGoogleDetails();
			await promote();
			await checkSend(1);
			expect(remote(resource)?.organizations).toEqual([{ ...role, title: "Chair" }]);
		});
		it("remembers a kept nickname and updates it in place", async () => {
			const resource = await link(person({ latin: "David" }, { nickname: "Dave" }));
			const davy = { value: "Davy", type: "DEFAULT" };
			control().google.edit(resource, { nicknames: [davy] });
			const edit = (nickname: string) =>
				runtime.ctx.db.updateTable("person").set({ nickname }).execute();
			await edit("David");
			await checkSend(0, 1);
			await review(
				{ nickname: { entries: [{ value: "David" }] } },
				{ nickname: { entries: [{ value: "Davy" }] } },
				"keep_google",
			);
			expect(remote(resource)?.nicknames).toEqual([davy]);
			expect((await saved()).nicknames.carried).toEqual({ 0: { value: "Davy" } });
			await edit("Dawei");
			await checkSend(1);
			expect(remote(resource)?.nicknames).toEqual([{ ...davy, value: "Dawei" }]);
		});
		it("asks before removing a substituted nickname even with a type", async () => {
			const resource = await link(person({ latin: "David" }, { nickname: "Dave" }));
			const davy = { value: "Davy", type: "DEFAULT" };
			control().google.edit(resource, { nicknames: [davy] });
			await runtime.ctx.db.updateTable("person").set({ nickname: "" }).execute();
			await checkSend(0, 1);
			await review({ nickname: { entries: [] } }, { nickname: { entries: [], removed: [davy] } });
			expect(remote(resource)?.nicknames).toEqual([]);
		});
		it("keeps both new nicknames when a substitution is ambiguous", async () => {
			const resource = await link(person({ latin: "David" }, { nickname: "Dave" }));
			const rows = [{ value: "Davy" }, { value: "Dawei" }];
			control().google.edit(resource, { nicknames: rows });
			await runtime.ctx.db.updateTable("person").set({ nickname: "David" }).execute();
			await checkSend(0, 1);
			await review(
				{ nickname: { entries: [], added: [{ value: "David" }] } },
				{ nickname: { entries: [] } },
			);
			expect(remote(resource)?.nicknames).toEqual([{ value: "David" }, ...rows]);
		});
		it.each([
			{ reason: "unchanged", rows: [north], kept: [] },
			{
				reason: "annotated",
				rows: [{ ...north, location: "Taipei" }],
				kept: [{ ...north, location: "Taipei" }],
			},
			{ reason: "removed", rows: [east], kept: [east] },
			{
				reason: "decorated only by Google",
				rows: [{ ...north, metadata: { primary: true }, formattedType: "Work", location: "" }],
				kept: [],
			},
			{
				reason: "marked past",
				rows: [{ ...vp, current: false }],
				kept: [{ ...vp, current: false }],
			},
			{
				reason: "dated",
				rows: [{ ...north, startDate: { year: 2020 }, jobDescription: "Design" }],
				kept: [{ ...north, startDate: { year: 2020 }, jobDescription: "Design" }],
			},
		])("starts a new job when the old role is $reason", async ({ reason, rows, kept }) => {
			const resource = await linkedPerson();
			control().google.edit(resource, { organizations: rows });
			if (reason !== "unchanged") await keepGoogleDetails();
			await runtime.ctx.db.updateTable("organization").set({ name_latin: "South" }).execute();
			await checkSend(1);
			expect(remote(resource)?.organizations).toEqual([south, ...kept]);
			await checkSend(0);
		});
		it("reviews the new job and removal of the disputed past job separately", async () => {
			const resource = await linkedPerson();
			control().google.edit(resource, { organizations: [vp] });
			await runtime.ctx.db.updateTable("organization").set({ name_latin: "South" }).execute();
			await checkSend(0, 1);
			expect(remote(resource)?.organizations).toEqual([vp]);
			await review(addition("South", "Director"), {
				organization: { entries: [], removed: [{ name: "North", title: "VP" }] },
			});
			expect(remote(resource)?.organizations).toEqual([south]);
		});
		const moveTo = (name_latin: string) =>
			runtime.ctx.db.updateTable("organization").set({ name_latin }).execute();
		it("asks when both sides add a role at the same organization", async () => {
			const resource = await link(person({ latin: "David" }));
			const role = { name: "North", title: "VP" };
			control().google.edit(resource, { organizations: [role] });
			const { db } = runtime.ctx;
			const { id } = await db.selectFrom("person").select("id").executeTakeFirstOrThrow();
			const [detail] = await loadPersonDetails(db, [id]);
			const edit = person(
				{ latin: "David" },
				{ identities: [identity({ latin: "North" }, [{ latin: "Director" }])] },
			);
			await savePerson(
				runtime.ctx,
				id,
				{ edit, baseUpdatedAt: detail?.updatedAt ?? null },
				"owner",
			);
			await checkSend(0, 1);
			expect(remote(resource)?.organizations).toEqual([role]);
			await review(title("Director"), title("VP"));
			expect(remote(resource)?.organizations).toEqual([north]);
		});
		it("asks when the new job is at an organization Google already lists", async () => {
			const resource = await linkedPerson();
			const listed = { ...south, title: "VP" };
			control().google.edit(resource, { organizations: [north, listed] });
			await moveTo("South");
			await checkSend(0, 1);
			expect(remote(resource)?.organizations).toEqual([north, listed]);
			await review(title("Director", "South"), {
				organization: {
					entries: [{ name: "South", title: "VP" }],
					removed: [{ name: "North", title: "Director" }],
				},
			});
			expect(remote(resource)?.organizations).toEqual([south]);
		});
		it("asks when the role returns to the organization whose Google title was kept", async () => {
			const resource = await linkedPerson();
			control().google.edit(resource, { organizations: [vp] });
			await moveTo("South");
			await checkSend(0, 1);
			await review(
				addition("South", "Director"),
				{ organization: { entries: [], removed: [{ name: "North", title: "VP" }] } },
				"keep_google",
			);
			await moveTo("North");
			await checkSend(0, 1);
			expect(remote(resource)?.organizations).toEqual([vp]);
			await review(title("Director"), title("VP"));
			expect(remote(resource)?.organizations).toEqual([north]);
			const { organizations } = await saved();
			expect(organizations.carried).toEqual({ 0: north });
			expect(organizations.keptPastJob).toBeUndefined();
		});
		it("asks before adding the new role next to its organization after a declined job change", async () => {
			const resource = await linkedPerson();
			control().google.edit(resource, { organizations: [vp] });
			await moveTo("South");
			await checkSend(0, 1);
			await review(
				addition("South", "Director"),
				{ organization: { entries: [], removed: [{ name: "North", title: "VP" }] } },
				"keep_google",
			);
			const listed = { ...south, title: "Manager" };
			control().google.edit(resource, { organizations: [vp, listed] });
			await promote();
			await checkSend(0, 1);
			expect(remote(resource)?.organizations).toEqual([vp, listed]);
			await review(title("Chair", "South"), title("Manager", "South"));
			expect(remote(resource)?.organizations).toEqual([vp, { ...south, title: "Chair" }]);
		});
		it("keeps the local role on its Google row after renaming only the letter case", async () => {
			const resource = await linkedPerson();
			const located = { ...north, location: "Taipei" };
			control().google.edit(resource, { organizations: [located] });
			await keepGoogleDetails();
			await moveTo("NORTH");
			await checkSend(1);
			expect(remote(resource)?.organizations).toEqual([{ ...located, name: "NORTH" }]);
		});
		it("keeps an annotated past job after removing the local role", async () => {
			const resource = await linkedPerson();
			const role = { ...north, endDate: { month: 2, day: 29 } };
			control().google.edit(resource, { organizations: [role] });
			await keepGoogleDetails();
			await removeRole();
			await checkSend(0);
			expect(remote(resource)?.organizations).toEqual([role]);
		});
		it.each([true, false])(
			"repairs a missing role baseline alongside an extra organization (edited %s)",
			async (edited) => {
				const resource = await linkedPerson();
				const previous = await saved();
				delete previous.organizations;
				await replaceBaseline(previous);
				control().google.edit(resource, { organizations: [east, north] });
				if (edited) await promote();
				await checkSend(0, edited ? 1 : 0);
				expect(remote(resource)?.organizations).toEqual([east, north]);
				if (edited) await review(title("Chair"), title("Director"));
				const role = edited ? chair : north;
				expect(remote(resource)?.organizations).toEqual([east, role]);
				expect((await saved()).organizations).toMatchObject({
					mine: [role],
					google: [east, role],
					carried: { 0: role },
				});
				await checkSend(0);
			},
		);
		it("repairs unreadable contact and nickname baselines without deleting extras", async () => {
			const resource = await link(
				person(
					{ latin: "David" },
					{
						nickname: "Dave",
						contacts: [
							contact("phone", "0223456789", { extension: "123" }),
							contact("phone", "0933333333"),
						],
					},
				),
			);
			const previous = await saved();
			previous.phoneNumbers = null;
			delete previous.nicknames;
			await replaceBaseline(previous);
			const other = { type: "Work", value: "+886223456789,456" };
			const same = {
				type: "Work",
				value: "+886223456789 ext. 123",
				canonicalForm: "+886223456789",
			};
			const extra = { value: "Davy" };
			control().google.edit(resource, { phoneNumbers: [other, same], nicknames: [extra] });
			await checkSend(0, 1);
			const mine = { type: "Home", value: "+886223456789,123" };
			await review(
				{
					phones: { entries: [mine], added: [thirdPhone] },
					nickname: { entries: [], added: [{ value: "Dave" }] },
				},
				{
					phones: { entries: [{ type: same.type, value: same.value }] },
					nickname: { entries: [] },
				},
			);
			expect(remote(resource)?.phoneNumbers).toEqual([other, { ...same, ...mine }, thirdPhone]);
			expect(remote(resource)?.nicknames).toEqual([{ value: "Dave" }, extra]);
		});
		it("pairs a phone type change independently of a removed phone", async () => {
			const resource = await link(
				person(
					{ latin: "David" },
					{ contacts: [contact("phone", "0912345678"), contact("phone", "0933333333")] },
				),
			);
			const a = { ...firstPhone, type: "Office" };
			const b = { ...thirdPhone, type: "Work" };
			control().google.edit(resource, { phoneNumbers: [a, b] });
			await runtime.ctx.db
				.deleteFrom("contact_point")
				.where("normalized", "=", firstPhone.value)
				.execute();
			await editType("Office");
			await checkSend(0, 1);
			expect(remote(resource)?.phoneNumbers).toEqual([a, b]);
			await review(
				{ phones: { entries: [{ value: thirdPhone.value, type: "Office" }] } },
				{ phones: { entries: [{ value: thirdPhone.value, type: "Work" }], removed: [a] } },
			);
			expect(remote(resource)?.phoneNumbers).toEqual([{ ...b, type: "Office" }]);
		});
		it("reviews an address type when bilingual streets swap order", async () => {
			const resource = await link(
				person(
					{ latin: "David" },
					{ contacts: [contact("address", "大街", { valueLatin: "Main St" })] },
				),
			);
			const local = { type: "Home", formattedValue: "大街", streetAddress: "大街" };
			const latin = { type: "Home", formattedValue: "Main St", streetAddress: "Main St" };
			const edited = { ...local, type: "Work", city: "Taipei" };
			control().google.edit(resource, { addresses: [edited, latin] });
			await english();
			expect((await saved()).addresses.mine).toEqual([local, latin]);
			await keepGoogleDetails();
			expect(remote(resource)?.addresses).toEqual([edited, latin]);
			await runtime.ctx.db.updateTable("contact_point").set({ label: "Office" }).execute();
			await checkSend(1);
			expect(remote(resource)?.addresses).toEqual([
				{ ...local, type: "Office" },
				{ ...latin, type: "Office" },
			]);
		});
		it("updates a phone type after Keep Google's without duplicating it", async () => {
			const resource = await linkedPerson();
			const work = { ...firstPhone, type: "Work" };
			control().google.edit(resource, { phoneNumbers: [work] });
			await editType("Office");
			await checkSend(0, 1);
			await review(
				{ phones: { entries: [{ value: firstPhone.value, type: "Office" }] } },
				{ phones: { entries: [{ value: firstPhone.value, type: "Work" }] } },
				"keep_google",
			);
			expect(remote(resource)?.phoneNumbers).toEqual([work]);
			await editType("Personal");
			await checkSend(1);
			expect(remote(resource)?.phoneNumbers).toEqual([{ ...firstPhone, type: "Personal" }]);
		});
		it("refreshes a deleted tag group and accepts Keep Google's without provisioning it", async () => {
			const resource = await linkedPerson();
			await tagEveryone("Friends");
			await checkSend(1);
			const [group] = userGroups();
			if (!group) throw new Error("Missing group");
			const { google } = control();
			google.edit(resource, { organizations: [vp] });
			await promote();
			await checkSend(0, 1);
			const before = googleConflictSchema.parse(JSON.parse((await question()).payload_json));
			google.groups.delete(group.resourceName);
			google.edit(resource, { memberships: [myContacts] });
			const count = writes();
			await expect(answerConflict("keep_google")).rejects.toMatchObject({ code: "conflict" });
			const refreshed = googleConflictSchema.parse(JSON.parse((await question()).payload_json));
			expect(refreshed.hash).not.toBe(before.hash);
			expect(userGroups()).toEqual([]);
			await review(title("Chair"), title("VP"), "keep_google");
			expect(writes()).toBe(count);
			expect(groupWrites()).toEqual([]);
			expect(userGroups()).toEqual([]);
			expect(remote(resource)?.organizations).toEqual([vp]);
			expect(remote(resource)?.memberships).toEqual([myContacts]);
			expect((await question()).status).toBe("resolved");
		});
		it("recognizes a committed Review addition after a lost answer", async () => {
			const resource = await linkedPerson();
			control().google.edit(resource, { organizations: [east] });
			await promote();
			await checkSend(0, 1);
			control().google.loseNextUpdate = "500";
			await review(addition("North"), empty, "send_mine", 2);
			expect(await send()).toMatchObject({ unchanged: 1, conflicts: 0 });
			expect(writes()).toBe(2);
			expect(remote(resource)?.organizations).toEqual([chair, east]);
		});
		it("preserves field metadata and canonical forms through a dropped update", async () => {
			const resource = await linkedPerson();
			const metadata = { primary: true, source: { type: "CONTACT", id: "123" } };
			const names = [
				{ familyName: "David Wang", displayName: "D", unstructuredName: "D", metadata },
			];
			const number = {
				...firstPhone,
				canonicalForm: firstPhone.value,
				formattedType: "Home",
				metadata,
			};
			const extra = { ...east, metadata };
			control().google.edit(resource, {
				names,
				organizations: [{ ...north, metadata }, extra],
				phoneNumbers: [number],
			});
			await keepGoogleDetails();
			await promote();
			await editType("Office");
			control().google.loseNextUpdate = "drop";
			await checkSend(2);
			expect(remote(resource)?.names).toEqual(names);
			expect(remote(resource)?.phoneNumbers).toEqual([{ ...number, type: "Office" }]);
			expect(remote(resource)?.organizations).toEqual([{ ...chair, metadata }, extra]);
			await checkSend(0);
		});
		it("clears a Google city when rewriting the whole address on a type change", async () => {
			const resource = await linkedPerson();
			const row = {
				type: "Home",
				formattedValue: "Main St",
				streetAddress: "Main St",
				city: "Boston",
			};
			control().google.edit(resource, { addresses: [row] });
			await keepGoogleDetails();
			await runtime.ctx.db
				.updateTable("contact_point")
				.set({ label: "Office" })
				.where("kind", "=", "address")
				.execute();
			await checkSend(1);
			expect(remote(resource)?.addresses).toEqual([
				{ type: "Office", streetAddress: "Main St", formattedValue: "Main St" },
			]);
		});
		it("pairs a rewritten extension for review without adding a number", async () => {
			const resource = await link(
				person(
					{ latin: "David" },
					{ contacts: [contact("phone", "0223456789", { extension: "123" })] },
				),
			);
			const edited = { type: "Home", value: "+886223456789 ext. 123" };
			control().google.edit(resource, { phoneNumbers: [edited] });
			await editType("Office");
			await checkSend(0, 1);
			const office = { type: "Office", value: "+886223456789,123" };
			await review({ phones: { entries: [office] } }, { phones: { entries: [edited] } });
			expect(remote(resource)?.phoneNumbers).toEqual([office]);
		});
	});
	it.each([east, { name: "East" }])(
		"recognizes matching role removals alongside %j",
		async (extra) => {
			const resource = await linkedPerson();
			const google = control().google;
			google.edit(resource, { organizations: [extra] });
			await removeRole();
			expect(await send()).toMatchObject({ updated: 0, conflicts: 1, failed: 0 });
			await answerConflict("keep_google");
			expect(calls("batchUpdateContacts")).toHaveLength(0);
			expect(google.contacts.get(resource)?.organizations).toEqual([extra]);
			expect((await status()).conflicts).toBe(0);
		},
	);
	it("recognizes a committed role removal after losing the whole job", async () => {
		const resource = await linkedPerson();
		const google = control().google;
		google.edit(resource, { organizations: [north, east] });
		await keepGoogleDetails();
		const { baseline_json, etag } = await firstLink();
		await removeRole();
		expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
		expect(google.contacts.get(resource)?.organizations).toEqual([east]);
		await runtime.ctx.db.updateTable("google_link").set({ baseline_json, etag }).execute();
		expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
		expect(calls("batchUpdateContacts")).toHaveLength(1);
		expect(google.contacts.get(resource)?.organizations).toEqual([east]);
		expect((await status()).conflicts).toBe(0);
	});
	it("restores a missing role first without taking over a Google organization", async () => {
		const resource = await linkedPerson();
		const google = control().google;
		google.edit(resource, { organizations: [east] });
		await promote();
		expect(await send()).toMatchObject({ updated: 0, conflicts: 1 });
		expect(calls("batchUpdateContacts")).toHaveLength(0);
		const payload = await answerConflict("send_mine");
		expect(google.contacts.get(resource)?.organizations).toEqual([chair, east]);
		expect(payload.mine).toEqual({
			organization: { entries: [], added: [{ name: "North", title: "Chair" }] },
		});
		expect(payload.google).toEqual({ organization: { entries: [] } });
	});
	it("edits the matched role in place after Google prepends an organization", async () => {
		const resource = await linkedPerson();
		const google = control().google;
		google.edit(resource, { organizations: [east, { ...north, location: "Boston" }] });
		await keepGoogleDetails();
		await promote();
		expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
		expect(google.contacts.get(resource)?.organizations).toEqual([
			east,
			{ ...chair, location: "Boston" },
		]);
	});
	it("updates a reordered nickname without taking another nickname's type", async () => {
		const resource = await linkedPerson();
		const google = control().google;
		const edit = (nickname: string) =>
			runtime.ctx.db.updateTable("person").set({ nickname }).execute();
		const extra = { value: "D", type: "ALTERNATE_NAME" };
		google.edit(resource, { nicknames: [extra] });
		await keepGoogleDetails();
		await edit("Dave");
		expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
		expect(google.contacts.get(resource)?.nicknames).toEqual([{ value: "Dave" }, extra]);
		google.edit(resource, { nicknames: [extra, { value: "Dave", type: "DEFAULT" }] });
		await keepGoogleDetails();
		await edit("David");
		expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
		expect(google.contacts.get(resource)?.nicknames).toEqual([
			extra,
			{ value: "David", type: "DEFAULT" },
		]);
	});
	it("keeps a Google-only number through two local number replacements", async () => {
		const resource = await linkedPerson();
		const google = control().google;
		google.edit(resource, { phoneNumbers: [firstPhone, ...phone] });
		await keepGoogleDetails();
		await changePhone();
		expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
		expect(google.contacts.get(resource)?.phoneNumbers).toEqual([...phone, thirdPhone]);
		await runtime.ctx.db
			.updateTable("contact_point")
			.set({ value: "0944444444", normalized: "+886944444444" })
			.where("kind", "=", "phone")
			.execute();
		expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
		expect(google.contacts.get(resource)?.phoneNumbers).toEqual([
			...phone,
			{ type: "Home", value: "+886944444444" },
		]);
	});
	it("keeps a declined number replacement when another phone is added", async () => {
		const resource = await linkedPerson();
		const google = control().google;
		const { db } = runtime.ctx;
		const original = await db
			.selectFrom("contact_point")
			.selectAll()
			.where("kind", "=", "phone")
			.executeTakeFirstOrThrow();
		await db
			.insertInto("contact_point")
			.values({ ...original, id: newId(), value: "0955555555", normalized: "+886955555555" })
			.execute();
		expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
		google.edit(resource, { phoneNumbers: [firstPhone, ...phone] });
		await db
			.updateTable("contact_point")
			.set({ value: "0944444444", normalized: "+886944444444" })
			.where("value", "=", "0955555555")
			.execute();
		expect(await send()).toMatchObject({ updated: 0, conflicts: 1 });
		await answerConflict("keep_google");
		await db
			.insertInto("contact_point")
			.values({ ...original, id: newId(), value: "0933333333", normalized: thirdPhone.value })
			.execute();
		expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
		expect(google.contacts.get(resource)?.phoneNumbers).toEqual([firstPhone, ...phone, thirdPhone]);
	});
	it("accepts a matching phone removal while leaving unrelated extensions alone", async () => {
		const resource = await linkedPerson();
		const extra = { ...firstPhone, value: `${firstPhone.value},9` };
		control().google.edit(resource, { phoneNumbers: [extra] });
		await runtime.ctx.db.deleteFrom("contact_point").where("kind", "=", "phone").execute();
		expect(await send()).toMatchObject({ updated: 0, conflicts: 1 });
		await answerConflict("keep_google");
		expect(calls("batchUpdateContacts")).toHaveLength(0);
		expect(control().google.contacts.get(resource)?.phoneNumbers).toEqual([extra]);
	});
	it("separates a shared deletion from a new phone with a different local ID", async () => {
		const resource = await linkedPerson();
		const { db } = runtime.ctx;
		const row = await db
			.deleteFrom("contact_point")
			.where("kind", "=", "phone")
			.returningAll()
			.executeTakeFirstOrThrow();
		await db
			.insertInto("contact_point")
			.values({ ...row, id: newId(), value: "0933333333", normalized: thirdPhone.value })
			.execute();
		control().google.edit(resource, { phoneNumbers: phone });
		expect(await send()).toMatchObject({ updated: 0, conflicts: 1 });
		expect(control().google.contacts.get(resource)?.phoneNumbers).toEqual(phone);
		await answerConflict("send_mine");
		expect(control().google.contacts.get(resource)?.phoneNumbers).toEqual([thirdPhone]);
	});
	it("describes an order-only question without dumping entries", async () => {
		const resource = await linkedPerson();
		const { db } = runtime.ctx;
		const row = await db
			.selectFrom("contact_point")
			.selectAll()
			.where("kind", "=", "phone")
			.executeTakeFirstOrThrow();
		await db
			.insertInto("contact_point")
			.values({ ...row, id: newId(), value: "0933333333", normalized: thirdPhone.value })
			.execute();
		await send();
		const saved = JSON.parse((await firstLink()).baseline_json);
		const expected = saved.phoneNumbers.mine;
		delete saved.phoneNumbers;
		await replaceBaseline(saved);
		control().google.edit(resource, { phoneNumbers: [...expected].reverse() });
		expect(await send()).toMatchObject({ conflicts: 1, failed: 0 });
		const payload = await answerConflict("send_mine");
		expect(payload.mine.phones).toEqual({ entries: [], orderOnly: true });
		expect(control().google.contacts.get(resource)?.phoneNumbers).toEqual(expected);
	});
	it("treats legacy language as current and repairs invalid baseline JSON", async () => {
		const resource = await linkedPerson();
		const { db } = runtime.ctx;
		const saved = JSON.parse((await firstLink()).baseline_json);
		delete saved.names.language;
		await replaceBaseline(saved);
		await db.updateTable("person").set({ name_local: "王小明" }).execute();
		expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
		expect(control().google.contacts.get(resource)?.names).toMatchObject([
			{ familyName: "王小明 David Wang" },
		]);
		await db.updateTable("google_link").set({ baseline_json: "{" }).execute();
		expect(await send()).toMatchObject({ updated: 1, failed: 0, conflicts: 0 });
		expect(calls("batchUpdateContacts")).toHaveLength(1);
		expect(await send()).toMatchObject({ unchanged: 1, failed: 0, conflicts: 0 });
	});
	it("keeps an unreviewed phone type in dispute across a sibling addition", async () => {
		const resource = await linkedPerson();
		const { db } = runtime.ctx;
		const original = await db
			.selectFrom("contact_point")
			.selectAll()
			.where("kind", "=", "phone")
			.executeTakeFirstOrThrow();
		const work = { ...firstPhone, type: "Work" };
		control().google.edit(resource, { phoneNumbers: [work] });
		await db
			.insertInto("contact_point")
			.values({ ...original, id: newId(), value: "0933333333", normalized: thirdPhone.value })
			.execute();
		expect(await send()).toMatchObject({ updated: 0, conflicts: 1 });
		expect(control().google.contacts.get(resource)?.phoneNumbers).toEqual([work]);
		await db
			.updateTable("contact_point")
			.set({ label: "Office" })
			.where("id", "=", original.id)
			.execute();
		expect(await send()).toMatchObject({ skipped: 1, updated: 0 });
		await expect(answerConflict("send_mine")).rejects.toMatchObject({ code: "conflict" });
		const payload = await answerConflict("send_mine");
		expect(payload.mine).toEqual({
			phones: { entries: [{ value: firstPhone.value, type: "Office" }], added: [thirdPhone] },
		});
		expect(control().google.contacts.get(resource)?.phoneNumbers).toEqual([
			{ ...firstPhone, type: "Office" },
			thirdPhone,
		]);
	});
	it("previews only the competing type and writes that exact phone change", async () => {
		const resource = await linkedPerson();
		const google = control().google;
		const remote = { ...firstPhone, type: "Work", canonicalForm: firstPhone.value };
		google.edit(resource, { phoneNumbers: [...phone, remote] });
		await editType("Office");
		expect(await send()).toMatchObject({ updated: 0, conflicts: 1 });
		const { mine, google: other } = await answerConflict("send_mine");
		expect(mine).toEqual({ phones: { entries: [{ value: firstPhone.value, type: "Office" }] } });
		expect(other).toEqual({ phones: { entries: [{ value: firstPhone.value, type: "Work" }] } });
		expect(google.contacts.get(resource)?.phoneNumbers).toEqual([
			...phone,
			{ ...remote, type: "Office" },
		]);
	});
	it("asks before removing a number whose type changed in Google", async () => {
		const resource = await linkedPerson();
		control().google.edit(resource, {
			phoneNumbers: [...phone, { ...firstPhone, type: "Office" }],
		});
		await runtime.ctx.db.deleteFrom("contact_point").where("kind", "=", "phone").execute();
		expect(await send()).toMatchObject({ updated: 0, conflicts: 1 });
		const payload = await answerConflict("send_mine");
		expect(payload.google).toEqual({
			phones: { entries: [], removed: [{ ...firstPhone, type: "Office" }] },
		});
		expect(control().google.contacts.get(resource)?.phoneNumbers).toEqual(phone);
	});
	it("switches the agreed organization language while preserving a kept name", async () => {
		const resource = await linkedPerson();
		const google = control().google;
		const { db, now } = runtime.ctx;
		await db.updateTable("organization").set({ name_local: "北方" }).execute();
		await send();
		const names = [{ givenName: "Else", familyName: "Chen" }];
		google.edit(resource, { names });
		await db.updateTable("person").set({ name_local: "王小明" }).execute();
		expect(await send()).toMatchObject({ conflicts: 1 });
		await answerConflict("keep_google");
		await writeSetting(db, now().toISOString(), "preferences", {
			...(await readSetting(db, "preferences")),
			language: "en",
		});
		expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
		expect(google.contacts.get(resource)?.names).toEqual(names);
		expect(google.contacts.get(resource)?.organizations).toEqual([
			{ ...north, name: "North 北方" },
		]);
		expect(JSON.parse((await firstLink()).baseline_json).names).toMatchObject({
			language: "en",
			mine: [{ familyName: "David Wang 王小明" }],
		});
		expect(await send()).toMatchObject({ unchanged: 1, conflicts: 0 });
	});
	it("asks about an unreviewed Google name on a language switch", async () => {
		const resource = await linkedPerson();
		const names = [{ familyName: "Changed" }];
		control().google.edit(resource, { names });
		const { db, now } = runtime.ctx;
		await writeSetting(db, now().toISOString(), "preferences", {
			...(await readSetting(db, "preferences")),
			language: "en",
		});
		expect(await send()).toMatchObject({ updated: 0, conflicts: 1 });
		expect(calls("batchUpdateContacts")).toHaveLength(0);
		expect(control().google.contacts.get(resource)?.names).toEqual(names);
		await db.updateTable("person").set({ name_local: "王小明" }).execute();
		expect(await send()).toMatchObject({ updated: 0, skipped: 1 });
		expect(control().google.contacts.get(resource)?.names).toEqual(names);
	});
	it("repairs a missing equal field and asks about an unreadable differing field", async () => {
		const resource = await linkedPerson();
		const saved = JSON.parse((await firstLink()).baseline_json);
		delete saved.phoneNumbers;
		await replaceBaseline(saved);
		expect(await send()).toMatchObject({ updated: 1, failed: 0, conflicts: 0 });
		expect(JSON.parse((await firstLink()).baseline_json).phoneNumbers.mine).toEqual([firstPhone]);
		await replaceBaseline({ ...saved, phoneNumbers: { mine: [null], google: "bad" } });
		control().google.edit(resource, { phoneNumbers: phone });
		expect(await send()).toMatchObject({ updated: 0, failed: 0, conflicts: 1 });
		expect(calls("batchUpdateContacts")).toHaveLength(0);
		await answerConflict("keep_google");
		expect(await send()).toMatchObject({ unchanged: 1, conflicts: 0 });
	});
	it("echoes a free-form name but drops it when writing structured parts", async () => {
		const resource = await linkedPerson();
		const google = control().google;
		const name = {
			familyName: "王大明 David Wang",
			phoneticGivenName: "Dei",
			unstructuredName: "Old name",
		};
		google.edit(resource, { names: [name] });
		await keepGoogleDetails();
		await promote();
		expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
		expect(google.contacts.get(resource)?.names).toEqual([name]);
		await runtime.ctx.db.updateTable("person").set({ name_local: "王小明" }).execute();
		expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
		expect(google.contacts.get(resource)?.names).toEqual([
			{
				familyName: "王小明 David Wang",
				phoneticGivenName: "Dei",
				givenName: "",
				middleName: "",
				phoneticFamilyName: "",
				honorificPrefix: "",
				honorificSuffix: "",
			},
		]);
	});
	it("reports the Google lease through HTTP and the authorization redirect", async () => {
		const callback = await authorization();
		const { ctx } = runtime;
		const warn = vi.spyOn(ctx.log, "warn");
		await ctx.db
			.insertInto("auth_secret")
			.values({ key: "google_busy", value_json: "send", updated_at: ctx.now().toISOString() })
			.execute();
		for (const response of [
			await client.request("/api/google/start", start),
			await client.request("/api/google/disconnect", post),
			await client.request("/api/google/options", {
				method: "PUT",
				body: JSON.stringify({ daily: false, tagIds: null, base: null }),
			}),
			await client.request("/api/google/start-over", {
				...post,
				body: JSON.stringify({
					email: "a@example.com",
					linkEmail: null,
					confirmed: true,
				}),
			}),
			await client.request(callback),
		]) {
			expect(response.status).toBe(503);
			expect(await response.json()).toEqual({
				error: {
					code: "busy",
					message: "Google Contacts sync is running. Try again when it finishes.",
					details: { reason: "google_busy" },
				},
			});
		}
		expect(warn).not.toHaveBeenCalledWith("database busy", expect.anything());
		const redirect = await client.request(callback, { headers: { "sec-fetch-mode": "navigate" } });
		expect(redirect.headers.get("location")).toBe("/settings?section=google&authorization=busy");
	});
	it("serializes a final failure with a start-over racing the settings read", async () => {
		await connect();
		const { ctx } = runtime;
		const { id } = await queueSend(ctx);
		const linkEmail = "previous@example.com";
		await writeSetting(ctx.db, ctx.now().toISOString(), "googleRun", {
			generation: 0,
			linkEmail,
			pending: 3,
			last: null,
		});
		const read = settings.readSetting;
		let reset: Promise<void> | undefined;
		let reads = 0;
		vi.spyOn(settings, "readSetting").mockImplementation(async (db, key) => {
			const value = await read(db, key);
			// The first read discovers the account mismatch. Race the second,
			// after the Google lease is gone, with a confirmed reset.
			if (key === "googleRun" && ++reads === 2) {
				reset = startOverGoogle(ctx, { email: control().google.email, linkEmail });
				if (db === ctx.db) await reset;
			}
			return value;
		});
		await googleWorker(ctx).idle();
		expect(reset).toBeDefined();
		await reset;
		expect((await getJob(ctx.db, id)).status).toBe("failed");
		expect(await read(ctx.db, "googleRun")).toEqual({
			generation: 1,
			linkEmail: null,
			pending: 0,
			last: null,
		});
	});
	it("preserves Google name, organization and email details on a title edit", async () => {
		const resource = await linkedPerson();
		const google = control().google;
		const names = [{ givenName: "David", phoneticGivenName: "Dei", phoneticMiddleName: "Mi" }];
		const emailAddresses = [{ value: "David@example.com", type: "Home", displayName: "Dave" }];
		const extra = { name: "East", location: "Taipei" };
		google.edit(resource, {
			names,
			emailAddresses,
			organizations: [
				{ name: "North", title: "Director", department: "", jobDescription: "Research" },
				extra,
			],
		});
		await keepGoogleDetails();
		await runtime.ctx.db.updateTable("identity_title").set({ title_latin: "Chair" }).execute();
		expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
		expect(google.contacts.get(resource)).toMatchObject({
			names,
			emailAddresses,
			organizations: [{ name: "North", title: "Chair", jobDescription: "Research" }, extra],
		});
		const baseline = JSON.parse((await firstLink()).baseline_json);
		expect(baseline.organizations.google).toEqual(google.contacts.get(resource)?.organizations);
		expect(baseline.organizations.updateTime).toEqual(expect.any(String));
		expect(google.contacts.get(resource)?.metadata).toMatchObject({
			sources: [{ updateTime: baseline.organizations.updateTime }],
		});
	});
	it("holds notes until the owner keeps Google phone edits", async () => {
		const resource = await linkedPerson();
		const google = control().google;
		const before = await firstLink();
		google.edit(resource, { phoneNumbers: phone });
		await runtime.ctx.db.updateTable("person").set({ note: "My notes" }).execute();
		expect(await send()).toMatchObject({ updated: 0, conflicts: 1 });
		expect(await firstLink()).toEqual(before);
		expect(google.contacts.get(resource)?.biographies).toEqual([]);
		await answerConflict("keep_google");
		expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
		expect(google.contacts.get(resource)).toMatchObject({
			phoneNumbers: phone,
			biographies: [{ value: "My notes" }],
		});
		expect(JSON.parse((await firstLink()).baseline_json).phoneNumbers.google).toEqual(phone);
	});
	it("asks only about phones and keeps Google's phone across an organization rename", async () => {
		const { resource, row, payload, answer } = await phoneConflict();
		expect(Object.keys(payload.mine)).toEqual(["phones"]);
		expect(Object.keys(payload.google)).toEqual(["phones"]);
		await answerReviewItem(runtime.ctx, row.id, { ...answer, decision: "keep_google" }, "owner");
		await runtime.ctx.db.updateTable("organization").set({ name_latin: "South" }).execute();
		expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
		expect(control().google.contacts.get(resource)).toMatchObject({
			phoneNumbers: phone,
			organizations: [{ name: "South" }],
		});
	});
	it("changes only the projected fields on an export language switch", async () => {
		const resource = await linkedPerson();
		const { ctx } = runtime;
		const google = control().google;
		const names = google.contacts.get(resource)?.names;
		google.edit(resource, { phoneNumbers: phone, organizations: [{ name: "Remote" }] });
		await keepGoogleDetails();
		await writeSetting(ctx.db, ctx.now().toISOString(), "preferences", {
			...(await readSetting(ctx.db, "preferences")),
			language: "en",
		});
		expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
		expect(google.contacts.get(resource)?.names).not.toEqual(names);
		expect(google.contacts.get(resource)).toMatchObject({
			phoneNumbers: phone,
			organizations: [{ name: "Remote" }],
		});
	});
	it.each(["500", "drop"] as const)(
		"recognizes three committed updates after a lost response (%s)",
		async (loss) => {
			await connect();
			await seed(3);
			await send();
			await runtime.ctx.db.updateTable("person").set({ note: "Sent" }).execute();
			control().google.loseNextUpdate = loss;
			expect(await send()).toMatchObject({ updated: 3, conflicts: 0, failed: 0, error: null });
			expect(calls("batchUpdateContacts")).toHaveLength(2);
			const links = await runtime.ctx.db.selectFrom("google_link").selectAll().execute();
			for (const link of links) {
				expect(link.last_error).toBe("");
				expect(control().google.contacts.get(link.resource_name)).toMatchObject({
					etag: link.etag,
					biographies: [{ value: "Sent" }],
				});
			}
			expect(await send()).toMatchObject({ unchanged: 3 });
			expect((await status()).conflicts).toBe(0);
		},
	);
	it("records identical edits without a question or write", async () => {
		const resource = await linkedPerson();
		control().google.edit(resource, {
			biographies: [{ value: "Same", contentType: "TEXT_PLAIN" }],
		});
		await runtime.ctx.db.updateTable("person").set({ note: "Same" }).execute();
		expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
		expect(calls("batchUpdateContacts")).toHaveLength(0);
		expect(await send()).toMatchObject({ unchanged: 1 });
	});
	it("hides unchanged phoneticGivenName in a name conflict and carries it through Send mine", async () => {
		const resource = await linkedPerson();
		const google = control().google;
		google.edit(resource, { names: [{ givenName: "Else", phoneticGivenName: "El" }] });
		await runtime.ctx.db
			.updateTable("person")
			.set({ name_local: "王小明", name_latin: "Al Wang" })
			.execute();
		expect(await send()).toMatchObject({ conflicts: 1 });
		const row = await question();
		const { google: values, hash, etag } = googleConflictSchema.parse(JSON.parse(row.payload_json));
		expect(values.name).toEqual({ entries: [{ givenName: "Else", familyName: "" }] });
		await answerReviewItem(
			runtime.ctx,
			row.id,
			{ action: "google_conflict", decision: "send_mine", etag, hash },
			"owner",
		);
		expect(google.contacts.get(resource)?.names).toMatchObject([{ phoneticGivenName: "El" }]);
	});
	it("leaves Google's derived free-form name out of a name question", async () => {
		const resource = await linkedPerson();
		control().google.edit(resource, { names: [{ givenName: "Else", unstructuredName: "Else" }] });
		await runtime.ctx.db
			.updateTable("person")
			.set({ name_local: "王小明", name_latin: "Al Wang" })
			.execute();
		expect(await send()).toMatchObject({ conflicts: 1 });
		const payload = googleConflictSchema.parse(JSON.parse((await question()).payload_json));
		expect(payload.mine.name).toEqual({
			entries: [{ givenName: "", familyName: "王小明 Al Wang" }],
		});
		expect(payload.google.name).toEqual({ entries: [{ givenName: "Else", familyName: "" }] });
	});
	describe("Extra Google contacts after a merge", () => {
		const links = () =>
			runtime.ctx.db.selectFrom("google_link").selectAll().orderBy("person_id").execute();
		const questions = () =>
			runtime.ctx.db
				.selectFrom("review_item")
				.selectAll()
				.where("kind", "=", "google_merged")
				.execute();
		async function extra() {
			const rows = await questions();
			expect(rows).toHaveLength(1);
			const row = rows[0];
			if (!row) throw new Error("Missing merge question");
			const payload = googleMergedSchema.parse(JSON.parse(row.payload_json));
			const answer = (decision: "delete" | "keep" | "later") => ({
				...post,
				body: JSON.stringify({ action: "google_merged", decision, hash: payload.hash }),
			});
			const path = `/api/review/${row.id}/answer`;
			return {
				row,
				payload,
				answer,
				path,
				choose: (decision: "delete" | "keep" | "later") => client.request(path, answer(decision)),
			};
		}
		async function merge() {
			await connect();
			await seed(2);
			expect(await send()).toMatchObject({ created: 2 });
			const [kept, merged] = await links();
			if (!kept || !merged) throw new Error("Expected two links");
			const { ctx } = runtime;
			await mergePeople(ctx, kept.person_id, merged.person_id, "owner");
			// Each send below includes the new member even when the fields already match.
			const afterSend = {
				...kept,
				baseline_json: JSON.stringify({
					...JSON.parse(kept.baseline_json),
					contributors: [kept.person_id, merged.person_id].sort(),
				}),
			};
			return { ctx, kept: afterSend, merged, google: control().google };
		}

		it("batches the extra contact with the kept contact and keeps sending after Decide later", async () => {
			const { ctx, kept, merged, google } = await merge();
			const group = google.addGroup("Cycling");
			const { person } = google.edit(merged.resource_name, {
				phoneNumbers: [{ value: "555-0100", type: "Home", metadata: { primary: true } }],
				organizations: [{ name: "North", startDate: { year: 2020, month: 8 } }],
				biographies: [{ value: "Only in Google" }],
				memberships: [{ contactGroupMembership: { contactGroupResourceName: group.resourceName } }],
			});
			await ctx.db
				.updateTable("person")
				.set({ note: "Here" })
				.where("id", "=", kept.person_id)
				.execute();
			expect(await send()).toMatchObject({ updated: 1, skipped: 0 });
			expect(calls("batchGet")).toHaveLength(1);
			expect(google.contacts.get(kept.resource_name)?.biographies).toMatchObject([
				{ value: "Here" },
			]);
			const { row, payload, choose } = await extra();
			expect(row).toMatchObject({ person_id: kept.person_id, status: "open" });
			expect(payload).toMatchObject({
				mergedId: merged.person_id,
				mergedName: "Contact 0",
				resourceName: merged.resource_name,
				etag: person.etag,
				google: { notes: "Only in Google", labels: ["Cycling"] },
			});
			expect(payload.google.phones).toEqual({ entries: [{ value: "555-0100", type: "Home" }] });
			expect(payload.google.organization).toEqual({
				entries: [{ name: "North", startDate: { year: 2020, month: 8 } }],
			});
			expect((await status()).conflicts).toBe(1);
			expect(await (await client.request("/api/review?kind=google")).json()).toMatchObject({
				items: [{ id: row.id, kind: "google_merged" }],
				counts: { google_merged: 1 },
			});
			expect((await choose("later")).status).toBe(200);
			await ctx.db
				.updateTable("person")
				.set({ note: "Again" })
				.where("id", "=", kept.person_id)
				.execute();
			expect(await send()).toMatchObject({ updated: 1, skipped: 0 });
			expect(await extra()).toMatchObject({
				row: { id: row.id, status: "open" },
				payload: { deferred: true },
			});
			await undoMergePeople(ctx, merged.person_id, "owner");
			expect((await extra()).row.status).toBe("dismissed");
			expect((await choose("delete")).status).toBe(409);
			expect(calls("deleteContact")).toHaveLength(0);
		});

		it("deletes only the extra contact, then undo creates exactly one new contact on the next send", async () => {
			const { kept, merged, google } = await merge();
			await send();
			const { choose } = await extra();
			expect((await choose("delete")).status).toBe(200);
			expect(calls(":deleteContact")).toMatchObject([
				{ method: "DELETE", path: `/v1/${merged.resource_name}:deleteContact` },
			]);
			expect([...google.contacts.keys()]).toEqual([kept.resource_name]);
			expect(await links()).toEqual([kept]);
			expect((await extra()).row).toMatchObject({
				status: "resolved",
				resolution_json: JSON.stringify({ decision: "delete" }),
			});
			expect(await send()).toMatchObject({ created: 0, unchanged: 1 });
			expect((await status()).conflicts).toBe(0);
			const undo = await client.request(`/api/people/${merged.person_id}/unmerge`, post);
			expect(await undo.json()).toMatchObject({ googleContactDeleted: true });
			expect(await send()).toMatchObject({ created: 1 });
			expect(await send()).toMatchObject({ created: 0 });
			expect(google.contacts.size).toBe(2);
			expect((await links())[1]).toMatchObject({
				person_id: merged.person_id,
				resource_name: expect.not.stringMatching(merged.resource_name),
			});
		});

		it("refreshes changed Google content and refuses the stale hash without deleting", async () => {
			const { merged, google } = await merge();
			await send();
			const original = await extra();
			const { person } = google.edit(merged.resource_name, {
				biographies: [{ value: "New note" }],
			});
			expect((await original.choose("delete")).status).toBe(409);
			const refreshed = await extra();
			expect(refreshed.row).toMatchObject({ id: original.row.id, status: "open" });
			expect(refreshed.payload).toMatchObject({ etag: person.etag, google: { notes: "New note" } });
			expect(refreshed.payload.hash).not.toBe(original.payload.hash);
			expect((await original.choose("delete")).status).toBe(409);
			expect(calls("deleteContact")).toHaveLength(0);
			expect(google.contacts.size).toBe(2);
		});

		it("resolves Delete without issuing DELETE when the extra contact is gone", async () => {
			const { merged, google, kept } = await merge();
			await send();
			google.deleteContact(merged.resource_name);
			expect((await (await extra()).choose("delete")).status).toBe(200);
			expect(calls("deleteContact")).toHaveLength(0);
			expect(await links()).toEqual([kept]);
			expect((await extra()).row.status).toBe("resolved");
		});

		it("rechecks the names before keeping the link and restores normal sending on undo", async () => {
			const { ctx, merged, google, kept } = await merge();
			await send();
			const before = control().requests.length;
			expect((await (await extra()).choose("keep")).status).toBe(200);
			expect(
				control()
					.requests.slice(before)
					.map((r) => r.path),
			).toEqual(["/token", "/v1/people:batchGet"]);
			expect(await links()).toEqual([kept, { ...merged, keep_after_merge: 1 }]);
			const requests = vi.spyOn(globalThis, "fetch");
			await send();
			await send();
			const reads = requests.mock.calls
				.map(([input]) => String(input instanceof Request ? input.url : input))
				.filter((url) => url.includes("people:batchGet"));
			expect(reads).toHaveLength(2);
			for (const url of reads)
				expect(new URL(url).searchParams.getAll("resourceNames")).toEqual([kept.resource_name]);
			requests.mockRestore();
			expect((await status()).conflicts).toBe(0);
			expect((await extra()).row.status).toBe("resolved");
			await undoMergePeople(ctx, merged.person_id, "owner");
			expect(await links()).toEqual([kept, merged]);
			await ctx.db
				.updateTable("person")
				.set({ note: "Back" })
				.where("id", "=", merged.person_id)
				.execute();
			expect(await send()).toMatchObject({ created: 0, updated: 1 });
			expect(google.contacts.get(merged.resource_name)?.biographies).toMatchObject([
				{ value: "Back" },
			]);
		});

		it("moves a sole link without asking about an extra contact", async () => {
			await connect();
			await seed();
			await send();
			const only = await firstLink();
			const { ctx } = runtime;
			const kept = await savePerson(
				ctx,
				null,
				{ edit: person({ latin: "Kept" }), baseUpdatedAt: null },
				"owner",
			);
			await mergePeople(ctx, kept.id, only.person_id, "owner");
			expect(await send()).toMatchObject({ created: 0, updated: 1 });
			expect(await questions()).toEqual([]);
			expect(await links()).toMatchObject([
				{ person_id: kept.id, resource_name: only.resource_name },
			]);
		});

		it("follows a merge chain only when the active destination is selected and dismisses detached questions on undo", async () => {
			const { ctx, kept, merged } = await merge();
			await seed();
			await send();
			const third = (await links()).find(
				(row) => row.person_id !== merged.person_id && row.person_id !== kept.person_id,
			);
			if (!third) throw new Error("Expected third contact");
			await mergePeople(ctx, third.person_id, kept.person_id, "owner");
			const select = (tagIds: string[] | null) =>
				writeSetting(ctx.db, ctx.now().toISOString(), "googleOptions", { tagIds, daily: false });
			await select([newId()]);
			await send();
			expect((await status()).conflicts).toBe(0);
			await select(null);
			await send();
			expect((await questions()).map((item) => [item.person_id, item.status])).toEqual([
				[third.person_id, "open"],
				[third.person_id, "open"],
			]);
			await undoMergePeople(ctx, kept.person_id, "owner");
			expect((await status()).conflicts).toBe(1);
			expect((await questions()).filter((item) => item.status === "open")).toMatchObject([
				{ person_id: kept.person_id },
			]);
			await send();
			expect((await questions()).filter((item) => item.status === "open")).toMatchObject([
				{ person_id: kept.person_id },
			]);
		});

		it("skips stopped extras even when their Google contact still exists", async () => {
			const { ctx, merged, google } = await merge();
			await ctx.db
				.updateTable("google_link")
				.set({ deleted_in_google: 1 })
				.where("person_id", "=", merged.person_id)
				.execute();
			await send();
			google.deleteContact(merged.resource_name);
			await send();
			expect(await questions()).toEqual([]);
			expect(await links()).toHaveLength(2);
		});

		it("forgets an active extra only on explicit NOT_FOUND", async () => {
			const { merged, kept, google } = await merge();
			control().enqueue(
				{},
				{},
				{ value: { responses: [{ person: google.contacts.get(kept.resource_name) }] } },
			);
			expect(await send()).toMatchObject({ error: "upstream_failed" });
			expect(await links()).toHaveLength(2);
			expect(await questions()).toEqual([]);
			await send();
			expect((await extra()).row.status).toBe("open");
			google.deleteContact(merged.resource_name);
			await send();
			expect(await links()).toHaveLength(1);
			expect((await status()).conflicts).toBe(0);
		});

		it("forgets an already missing extra contact without asking", async () => {
			const { merged, kept, google } = await merge();
			google.deleteContact(merged.resource_name);
			await send();
			expect(await questions()).toEqual([]);
			expect(await links()).toEqual([kept]);
		});

		it("recognizes a renamed extra contact and deletes by the name Google returns", async () => {
			const { merged, kept, google } = await merge();
			const canonical = "people/renamed";
			const renamed = google.edit(canonical, { ...google.contacts.get(merged.resource_name) });
			google.deleteContact(merged.resource_name);
			const response = { requestedResourceName: merged.resource_name, ...renamed };
			control().enqueue(
				{},
				{},
				{
					value: {
						responses: [
							response,
							{
								requestedResourceName: kept.resource_name,
								person: google.contacts.get(kept.resource_name),
							},
						],
					},
				},
			);
			await send();
			const { payload, choose } = await extra();
			expect(payload.resourceName).toBe(canonical);
			const keptResponse = {
				requestedResourceName: kept.resource_name,
				person: google.contacts.get(kept.resource_name),
			};
			control().enqueue(
				{},
				{ value: { responses: [{ ...response, requestedResourceName: canonical }, keptResponse] } },
			);
			expect((await choose("delete")).status).toBe(200);
			expect(calls("deleteContact")).toMatchObject([{ path: "/v1/people/renamed:deleteContact" }]);
			expect(await links()).toEqual([kept]);
		});

		it("keeps a deferred merge question open when a separate conflict is resolved", async () => {
			const { ctx, kept, google } = await merge();
			await send();
			const { choose } = await extra();
			expect((await choose("later")).status).toBe(200);
			google.edit(kept.resource_name, { biographies: [{ value: "Edited there" }] });
			await ctx.db
				.updateTable("person")
				.set({ note: "Edited here" })
				.where("id", "=", kept.person_id)
				.execute();
			expect(await send()).toMatchObject({ conflicts: 1 });
			expect((await status()).conflicts).toBe(2);
			const conflict = await question();
			const { hash, etag } = googleConflictSchema.parse(JSON.parse(conflict.payload_json));
			await answerReviewItem(
				ctx,
				conflict.id,
				{ action: "google_conflict", decision: "send_mine", hash, etag },
				"owner",
			);
			expect((await status()).conflicts).toBe(1);
			expect(await extra()).toMatchObject({ payload: { deferred: true }, row: { status: "open" } });
		});

		it("dismisses an extra contact question if Google now returns the kept contact for both links", async () => {
			const { merged, kept, google } = await merge();
			await send();
			const { choose } = await extra();
			const responses = [kept, merged].map((link) => ({
				requestedResourceName: link.resource_name,
				person: google.contacts.get(kept.resource_name),
			}));
			control().enqueue({}, {}, { value: { responses } });
			await send();
			expect((await extra()).row.status).toBe("dismissed");
			expect((await choose("delete")).status).toBe(409);
			expect(calls("deleteContact")).toHaveLength(0);
		});

		it("never deletes the kept contact when Google now lists the extra contact as the kept one", async () => {
			const { merged, kept, google } = await merge();
			await send();
			const { row, payload, choose } = await extra();
			const person = { ...google.contacts.get(kept.resource_name), etag: payload.etag };
			const responses = [merged, kept].map((link) => ({
				requestedResourceName: link.resource_name,
				person,
			}));
			control().enqueue({}, { value: { responses } });
			expect((await choose("delete")).status).toBe(409);
			expect(calls("deleteContact")).toHaveLength(0);
			expect(google.contacts.has(kept.resource_name)).toBe(true);
			expect((await extra()).row).toMatchObject({
				id: row.id,
				status: "dismissed",
				resolution_json: JSON.stringify({ reason: "same_contact" }),
			});
			expect(await links()).toEqual([kept, merged]);
		});

		it("preserves the link on a failed delete and accepts an explicit NOT_FOUND during deletion", async () => {
			const { merged, kept, google } = await merge();
			await send();
			const { choose } = await extra();
			control().enqueue({}, {}, { status: 403 });
			expect((await choose("delete")).ok).toBe(false);
			expect(await links()).toEqual([kept, merged]);
			expect((await extra()).row.status).toBe("open");
			const responses = [merged, kept].map((link) => ({
				requestedResourceName: link.resource_name,
				person: google.contacts.get(link.resource_name),
			}));
			control().enqueue({}, { value: { responses } });
			google.deleteContact(merged.resource_name);
			expect((await choose("delete")).status).toBe(200);
			expect(calls("deleteContact").map((r) => r.responseStatus)).toEqual([403, 404]);
			expect(await links()).toEqual([kept]);
		});

		it("refuses undo during the Google deletion lookup", async () => {
			const { ctx, merged } = await merge();
			await send();
			const { choose } = await extra();
			control().enqueue({}, { hold: "delete-lookup" });
			const pending = choose("delete");
			await heldCall("delete-lookup", "batchGet");
			await expect(undoMergePeople(ctx, merged.person_id, "owner")).rejects.toMatchObject({
				details: { reason: "google_busy" },
			});
			control().release("delete-lookup");
			expect((await pending).status).toBe(200);
			expect(calls("deleteContact")).toHaveLength(1);
			expect(await links()).toHaveLength(1);
		});

		it("dismisses the extra question when undo is retried after the send", async () => {
			const { ctx, merged } = await merge();
			control().enqueue({}, {}, { hold: "preflight" });
			const sending = send();
			await heldCall("preflight", "batchGet");
			await expect(undoMergePeople(ctx, merged.person_id, "owner")).rejects.toMatchObject({
				details: { reason: "google_busy" },
			});
			control().release("preflight");
			await sending;
			expect((await extra()).row.status).toBe("open");
			await undoMergePeople(ctx, merged.person_id, "owner");
			expect((await extra()).row.status).toBe("dismissed");
			expect(await links()).toHaveLength(2);
		});

		it("rejects a write token and excludes sends throughout an owner answer", async () => {
			const { ctx } = await merge();
			await send();
			const { choose, path, answer } = await extra();
			const { token } = await createApiToken(ctx.db, ctx.now().toISOString(), {
				name: "writer",
				scope: "write",
			});
			expect(
				(
					await client.anonymous(path, {
						...answer("delete"),
						headers: { authorization: `Bearer ${token}` },
					})
				).status,
			).toBe(403);
			control().enqueue({}, {}, { hold: "preflight" });
			const sending = send();
			await heldCall("preflight", "batchGet");
			expect((await choose("keep")).status).toBe(503);
			control().release("preflight");
			await sending;
			control().enqueue({}, {}, { hold: "delete" });
			const deleting = choose("delete");
			await heldCall("delete", "deleteContact");
			const { id } = await queueSend(ctx);
			await googleWorker(ctx).idle();
			expect((await getJob(ctx.db, id)).status).toBe("queued");
			control().release("delete");
			expect((await deleting).status).toBe(200);
		});
	});
	describe("Send again", () => {
		const again = (personId: string, resourceName: string, options = {}) =>
			client.request("/api/google/send-again", {
				...post,
				body: JSON.stringify({ personId, resourceName, ...options }),
			});

		async function stop() {
			const resource = await linkedPerson();
			const { google } = control();
			const saved = google.contacts.get(resource);
			google.deleteContact(resource);
			expect(await send()).toMatchObject({ conflicts: 1 });
			const { ctx } = runtime;
			const item = await ctx.db
				.selectFrom("review_item")
				.select("id")
				.where("kind", "=", "google_deleted")
				.executeTakeFirstOrThrow();
			await answerReviewItem(
				ctx,
				item.id,
				{
					action: "google_deleted",
					decision: "stop",
					resourceName: resource,
				},
				"owner",
			);
			const link = await firstLink();
			expect(link.deleted_in_google).toBe(1);
			return { resource, saved, link, personId: link.person_id };
		}

		it("lists stopped contacts for the owner and creates a missing contact just once on the next send", async () => {
			const { resource, personId, link } = await stop();
			expect(await (await client.request("/api/google/status")).json()).toMatchObject({
				stopped: 1,
				stoppedContacts: [
					{
						personId,
						resourceName: resource,
						name: "王大明 David Wang",
						lastSyncedAt: link.last_synced_at,
					},
				],
			});
			const { ctx } = runtime;
			const { token } = await createApiToken(ctx.db, ctx.now().toISOString(), {
				name: "writer",
				scope: "write",
			});
			const headers = { authorization: `Bearer ${token}` };
			const limited = await (await client.anonymous("/api/google/status", { headers })).json();
			expect(limited).toMatchObject({ stopped: 1 });
			expect(limited).not.toHaveProperty("stoppedContacts");
			expect(
				(
					await client.anonymous("/api/google/send-again", {
						...post,
						headers,
						body: JSON.stringify({ personId, resourceName: resource }),
					})
				).status,
			).toBe(403);
			const events: string[] = [];
			ctx.events.subscribe((e) => {
				events.push(e.type);
			});
			expect(await (await again(personId, resource, { preview: true })).json()).toEqual({
				personId,
				outcome: "create",
			});
			expect(await firstLink()).toEqual(link);
			expect(events).toEqual([]);
			expect(await (await again(personId, resource, { expected: "create" })).json()).toEqual({
				personId,
				outcome: "create",
			});
			expect(events).toContain("review");
			expect((await status()).stopped).toBe(0);
			expect(await ctx.db.selectFrom("google_link").selectAll().execute()).toEqual([]);
			expect(
				await ctx.db
					.selectFrom("change_log")
					.select(["entity_id", "after_json"])
					.where("action", "=", "google_send_again")
					.execute(),
			).toEqual([{ entity_id: personId, after_json: JSON.stringify({ outcome: "create" }) }]);
			expect(calls("batchCreateContacts")).toHaveLength(1);
			expect(await send()).toMatchObject({ created: 1, failed: 0 });
			const created = await firstLink();
			expect(created.person_id).toBe(personId);
			expect(created.resource_name).not.toBe(resource);
			expect([...control().google.contacts.keys()]).toEqual([created.resource_name]);
			expect(await send()).toMatchObject({ unchanged: 1 });
			expect(calls("batchCreateContacts")).toHaveLength(2);
		});

		it("preserves the restored baseline, reviews competing and Google-only edits together", async () => {
			const { resource, personId, saved, link } = await stop();
			const { google } = control();
			google.edit(resource, { ...saved, phoneNumbers: phone, organizations: [chair] });
			await changePhone();
			expect((await again(personId, resource, { expected: "create" })).status).toBe(409);
			expect(await firstLink()).toEqual(link);
			expect(await (await again(personId, resource)).json()).toEqual({
				personId,
				outcome: "resume",
			});
			expect(await firstLink()).toEqual({ ...link, deleted_in_google: 0 });
			expect(await send()).toMatchObject({ created: 0, conflicts: 1, updated: 0 });
			const payload = await answerConflict("send_mine");
			expect(payload.received?.after.organization).toBeDefined();
			expect(payload.received?.after.phones).toBeDefined();
			expect(google.contacts.get(resource)).toMatchObject({
				phoneNumbers: expect.arrayContaining([thirdPhone]),
				organizations: [north],
			});
			expect(calls("batchCreateContacts")).toHaveLength(1);
			expect(google.contacts.size).toBe(1);
		});

		it("rejects a stale resource, an active link and a different account without a lookup", async () => {
			const { resource, personId, link } = await stop();
			const reads = calls("batchGet").length;
			expect((await again(personId, "people/another")).status).toBe(409);
			await client.request("/api/google/disconnect", post);
			control().google.email = "another@example.com";
			await connect();
			expect((await again(personId, resource)).status).toBe(409);
			expect(await firstLink()).toEqual(link);
			await client.request("/api/google/disconnect", post);
			control().google.email = "me@example.com";
			await connect();
			await runtime.ctx.db.updateTable("google_link").set({ deleted_in_google: 0 }).execute();
			expect((await again(personId, resource)).status).toBe(409);
			expect(await firstLink()).toEqual({ ...link, deleted_in_google: 0 });
			expect(calls("batchGet")).toHaveLength(reads);
		});

		it("forgets the stopped link only when Google answers that the contact is not found", async () => {
			const { resource, personId, link, saved } = await stop();
			const missing = { requestedResourceName: resource, status: { code: 5 } };
			const denied = { requestedResourceName: resource, status: { code: 7 } };
			for (const responses of [[], [denied], [missing, missing]]) {
				control().enqueue({}, { value: { responses } });
				const response = await again(personId, resource);
				expect(await response.json()).toMatchObject({ error: { code: "upstream_failed" } });
				expect(await firstLink()).toEqual(link);
			}
			// Google can return the same contact under another resource name.
			const renamed = { ...saved, resourceName: "people/another" };
			control().enqueue(
				{},
				{ value: { responses: [{ requestedResourceName: resource, person: renamed }] } },
			);
			expect(await (await again(personId, resource, { preview: true })).json()).toEqual({
				personId,
				outcome: "resume",
			});
			expect(await firstLink()).toEqual(link);
		});

		it("excludes a running send and holds the lease throughout the lookup", async () => {
			const { resource, personId } = await stop();
			const { ctx } = runtime;
			await seed();
			control().enqueue({}, {}, { hold: "create" });
			const sending = send();
			await heldCall("create", "batchCreateContacts");
			expect((await again(personId, resource)).status).toBe(503);
			control().release("create");
			expect(await sending).toMatchObject({ skipped: 1, created: 1 });
			control().enqueue({}, { hold: "resume-lookup" });
			const resuming = again(personId, resource);
			await heldCall("resume-lookup", "batchGet");
			const { id } = await queueSend(ctx);
			await googleWorker(ctx).idle();
			expect((await getJob(ctx.db, id)).status).toBe("queued");
			control().release("resume-lookup");
			expect((await resuming).status).toBe(200);
		});

		it("reports an inherited stop, resumes on the kept person and returns the link on undo", async () => {
			const { resource, personId, saved, link } = await stop();
			const { ctx } = runtime;
			const kept = await savePerson(
				ctx,
				null,
				{ edit: person({ latin: "Kept" }), baseUpdatedAt: null },
				"owner",
			);
			const merge = await client.request(`/api/people/${kept.id}/merge`, {
				...post,
				body: JSON.stringify({ mergedId: personId }),
			});
			expect(await merge.json()).toMatchObject({ inheritedStoppedGoogleLink: true });
			const detail = async () => (await client.request(`/api/people/${kept.id}`)).json();
			expect(await detail()).toMatchObject({ googleStoppedResourceName: resource });
			expect(await firstLink()).toEqual({ ...link, person_id: kept.id });
			control().google.edit(resource, { ...saved });
			expect((await again(kept.id, resource)).status).toBe(200);
			expect(await detail()).not.toHaveProperty("googleStoppedResourceName");
			await undoMergePeople(ctx, personId, "owner");
			expect(await firstLink()).toEqual({ ...link, deleted_in_google: 0 });
		});

		it("keeps the existing link and hides a merged-away stop until undo", async () => {
			const { resource, personId, link } = await stop();
			const { ctx } = runtime;
			await seed();
			expect(await send()).toMatchObject({ created: 1, skipped: 1 });
			const kept = await ctx.db
				.selectFrom("google_link")
				.selectAll()
				.where("person_id", "!=", personId)
				.executeTakeFirstOrThrow();
			const record = await mergePeople(ctx, kept.person_id, personId, "owner");
			expect(record.inheritedGoogleLink).toBeUndefined();
			expect(record.inheritedStoppedGoogleLink).toBeUndefined();
			expect((await status()).stopped).toBe(0);
			expect((await again(personId, resource)).status).toBe(409);
			await undoMergePeople(ctx, personId, "owner");
			expect((await status()).stopped).toBe(1);
			expect(await ctx.db.selectFrom("google_link").selectAll().execute()).toEqual(
				expect.arrayContaining([link, kept]),
			);
		});

		it("refuses to change a link moved by a merge during the Google lookup", async () => {
			const { resource, personId, link } = await stop();
			const { ctx } = runtime;
			const kept = await savePerson(
				ctx,
				null,
				{ edit: person({ latin: "Kept" }), baseUpdatedAt: null },
				"owner",
			);
			control().enqueue({}, { hold: "resume-lookup" });
			const pending = again(personId, resource);
			await heldCall("resume-lookup", "batchGet");
			await mergePeople(ctx, kept.id, personId, "owner");
			control().release("resume-lookup");
			expect((await pending).status).toBe(409);
			expect(await firstLink()).toEqual({ ...link, person_id: kept.id });
		});
	});
	it.each(["stop", "recreate"] as const)(
		"asks about a missing unchanged contact and honors %s",
		async (decision) => {
			const resourceName = await linkedPerson();
			const { ctx } = runtime;
			control().google.deleteContact(resourceName);
			expect(await send()).toMatchObject({ failed: 0, conflicts: 1, error: null });
			expect((await status()).conflicts).toBe(1);
			const item = await ctx.db
				.selectFrom("review_item")
				.selectAll()
				.where("kind", "=", "google_deleted")
				.executeTakeFirstOrThrow();
			const answer = { action: "google_deleted", decision, resourceName } as const;
			await expect(answerReviewItem(ctx, item.id, answer, "token:writer")).rejects.toMatchObject({
				code: "forbidden",
			});
			await expect(
				answerReviewItem(ctx, item.id, { action: "dismiss" }, "owner"),
			).rejects.toMatchObject({ code: "bad_request" });
			await answerReviewItem(ctx, item.id, answer, "owner");
			expect((await status()).conflicts).toBe(0);
			await ctx.db.updateTable("person").set({ note: "Changed" }).execute();
			expect(await send()).toMatchObject({
				skipped: decision === "stop" ? 1 : 0,
				created: decision === "stop" ? 0 : 1,
				failed: 0,
			});
			expect((await firstLink()).resource_name === resourceName).toBe(decision === "stop");
		},
	);
	it("keeps the link when a contact asked about as deleted comes back under another resource name", async () => {
		const resourceName = await linkedPerson();
		const { ctx } = runtime;
		const { google } = control();
		const renamed = { ...google.contacts.get(resourceName), resourceName: "people/another" };
		google.deleteContact(resourceName);
		expect(await send()).toMatchObject({ conflicts: 1 });
		const item = await ctx.db
			.selectFrom("review_item")
			.select("id")
			.where("kind", "=", "google_deleted")
			.executeTakeFirstOrThrow();
		control().enqueue(
			{},
			{ value: { responses: [{ requestedResourceName: resourceName, person: renamed }] } },
		);
		await expect(
			answerReviewItem(
				ctx,
				item.id,
				{ action: "google_deleted", decision: "recreate", resourceName },
				"owner",
			),
		).rejects.toMatchObject({ code: "conflict" });
		expect((await firstLink()).resource_name).toBe(renamed.resourceName);
		expect(calls("batchCreateContacts")).toHaveLength(1);
	});
	it.each(["send", "answer"])("supersedes an open conflict on deletion during %s", async (when) => {
		const { resource, row, answer } = await phoneConflict();
		const { ctx } = runtime;
		control().google.deleteContact(resource);
		if (when === "send") expect(await send()).toMatchObject({ failed: 0, conflicts: 1 });
		else await answerReviewItem(ctx, row.id, { ...answer, decision: "send_mine" }, "owner");
		expect((await question()).status).toBe("dismissed");
		expect(
			await ctx.db.selectFrom("review_item").select("kind").where("status", "=", "open").execute(),
		).toEqual([{ kind: "google_deleted" }]);
	});
	it("retries a send queued behind a Review answer", async () => {
		const { row, answer } = await phoneConflict();
		const { ctx } = runtime;
		control().enqueue({}, { hold: "review-lookup" });
		const answering = answerReviewItem(
			ctx,
			row.id,
			{ ...answer, decision: "keep_google" },
			"owner",
		);
		await heldCall("review-lookup", "batchGet");
		const { id } = await queueSend(ctx);
		const worker = googleWorker(ctx);
		await worker.idle();
		const job = await getJob(ctx.db, id);
		control().release("review-lookup");
		await answering;
		expect(job.status).toBe("queued");
		clock = Date.parse(job.runAfter);
		await worker.idle();
		expect(await getJob(ctx.db, id)).toMatchObject({ status: "done", attempts: 2 });
		expect((await status()).last).toMatchObject({ jobId: id, unchanged: 1 });
	});
	it("records a queued send that fails before the first batch", async () => {
		await connect();
		const { ctx } = runtime;
		const { id } = await queueSend(ctx);
		await client.request("/api/google/disconnect", post);
		await googleWorker(ctx).idle();
		expect((await getJob(ctx.db, id)).status).toBe("failed");
		expect((await status()).last).toMatchObject({ jobId: id, error: "not_configured" });
	});
	it("carries unwritten details by normalized contact value when labels change", async () => {
		const resource = await linkedPerson();
		const google = control().google;
		google.edit(resource, {
			phoneNumbers: [{ value: "+886912345678", type: "Home", canonicalForm: "+886912345678" }],
			emailAddresses: [{ value: "David@example.com", type: "Home", displayName: "Dave" }],
			urls: [{ value: "https://example.com", type: "Home", formattedType: "Personal" }],
			addresses: [
				{ formattedValue: "Main St", streetAddress: "Main St", type: "Home", city: "Boston" },
			],
		});
		await keepGoogleDetails();
		const { db } = runtime.ctx;
		await db.updateTable("contact_point").set({ label: "Office" }).execute();
		for (const [kind, value] of [
			["email", "david@example.com"],
			["address", "Main  St"],
			["website", "https://www.example.com/"],
		] as const) {
			await db.updateTable("contact_point").set({ value }).where("kind", "=", kind).execute();
		}
		expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
		expect(google.contacts.get(resource)).toMatchObject({
			phoneNumbers: [{ type: "Office", canonicalForm: "+886912345678" }],
			emailAddresses: [{ type: "Office", value: "david@example.com", displayName: "Dave" }],
			urls: [{ type: "Office", value: "https://www.example.com/", formattedType: "Personal" }],
			addresses: [{ type: "Office", streetAddress: "Main  St" }],
		});
	});
	it("defers the person and sends only the answered field before the next send", async () => {
		const { resource, row, answer } = await phoneConflict();
		const { ctx } = runtime;
		await answerReviewItem(ctx, row.id, { ...answer, decision: "later" }, "owner");
		await ctx.db.updateTable("person").set({ note: "Local edit" }).execute();
		expect(await send()).toMatchObject({ skipped: 1, updated: 0 });
		expect((await status()).conflicts).toBe(1);
		expect(calls("batchUpdateContacts")).toHaveLength(0);
		await expect(
			answerReviewItem(ctx, row.id, { ...answer, decision: "send_mine" }, "owner"),
		).rejects.toMatchObject({ code: "conflict" });
		const refreshed = googleConflictSchema.parse(JSON.parse((await question()).payload_json));
		expect(Object.keys(refreshed.mine)).toEqual(["phones"]);
		await answerReviewItem(
			ctx,
			row.id,
			{ ...answer, hash: refreshed.hash, decision: "send_mine" },
			"owner",
		);
		expect(control().google.contacts.get(resource)).toMatchObject({
			biographies: [],
			phoneNumbers: [...phone, thirdPhone],
		});
		expect(await send()).toMatchObject({ updated: 1 });
		expect(control().google.contacts.get(resource)).toMatchObject({
			biographies: [{ value: "Local edit" }],
		});
	});
	it("refuses a stale answer when an unwritten detail changed in a conflicting field", async () => {
		const { resource, row, answer } = await phoneConflict();
		control().google.edit(resource, {
			phoneNumbers: [{ ...phone[0], formattedType: "New label" }],
		});
		await expect(
			answerReviewItem(runtime.ctx, row.id, { ...answer, decision: "send_mine" }, "owner"),
		).rejects.toMatchObject({ code: "conflict" });
		const refreshed = googleConflictSchema.parse(JSON.parse((await question()).payload_json));
		expect(refreshed.hash).not.toBe(answer.hash);
		expect(refreshed.google.phones).toEqual({ entries: [] });
		expect(calls("batchUpdateContacts")).toHaveLength(0);
	});
	it("honors the contact mask, clears omitted fields and rejects a stale etag", async () => {
		const resource = await linkedPerson();
		const { google } = control();
		const before = google.contacts.get(resource);
		const token = await peopleApi(runtime.ctx).authenticate();
		const write = async () =>
			fetch(`${mock().url}/v1/people:batchUpdateContacts`, {
				method: "POST",
				headers: { authorization: `Bearer ${token}` },
				body: JSON.stringify({
					updateMask: "phoneNumbers,biographies",
					readMask: "phoneNumbers,metadata",
					contacts: {
						[resource]: {
							etag: before?.etag,
							names: [],
							biographies: [{ value: "Edited", contentType: "TEXT_PLAIN" }],
						},
					},
				}),
			});
		expect((await write()).status).toBe(200);
		const after = google.contacts.get(resource);
		expect(after).toMatchObject({
			names: before?.names,
			phoneNumbers: [],
			biographies: [{ value: "Edited" }],
		});
		expect(after?.etag).not.toEqual(before?.etag);
		expect(await (await write()).json()).toMatchObject({
			updateResult: { [resource]: { status: { code: 9 } } },
		});
		expect(google.contacts.get(resource)).toEqual(after);
	});
	it.each([false, true])(
		"outlasts an abandoned lease and records a final failure if renewed (%s)",
		async (renew) => {
			await connect();
			const { ctx } = runtime;
			const key = "google_busy";
			const start = clock;
			await ctx.db
				.insertInto("auth_secret")
				.values({ key, value_json: "review", updated_at: ctx.now().toISOString() })
				.execute();
			const { id } = await queueSend(ctx);
			const worker = googleWorker(ctx);
			for (let i = 0; i < 3; i++) {
				await worker.idle();
				const job = await getJob(ctx.db, id);
				expect(job.status).toBe("queued");
				clock = Date.parse(job.runAfter);
				if (renew)
					await ctx.db
						.updateTable("auth_secret")
						.set({ updated_at: ctx.now().toISOString() })
						.where("key", "=", key)
						.execute();
			}
			expect(clock - start).toBeGreaterThan(45000);
			await worker.idle();
			expect((await getJob(ctx.db, id)).status).toBe(renew ? "failed" : "done");
			expect((await status()).last).toMatchObject({ jobId: id, error: renew ? "busy" : null });
		},
	);
	it("retains additional organizations across a lost removal and a new local role", async () => {
		const resource = await linkedPerson();
		const google = control().google;
		const extra = { name: "East", location: "Taipei" };
		const current = z
			.array(z.record(z.string(), z.unknown()))
			.parse(google.contacts.get(resource)?.organizations);
		google.edit(resource, { organizations: [...current, extra] });
		await keepGoogleDetails();
		await runtime.ctx.db.updateTable("identity").set({ is_current: 0 }).execute();
		google.loseNextUpdate = "500";
		expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
		expect(google.contacts.get(resource)?.organizations).toEqual([extra]);
		await runtime.ctx.db.updateTable("identity").set({ is_current: 1 }).execute();
		expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
		expect(google.contacts.get(resource)?.organizations).toEqual([...current, extra]);
	});
	it("refuses recreation when Google restored the contact before the answer", async () => {
		const resourceName = await linkedPerson();
		const { google } = control();
		const saved = google.contacts.get(resourceName);
		google.deleteContact(resourceName);
		await send();
		const { ctx } = runtime;
		const item = await ctx.db
			.selectFrom("review_item")
			.selectAll()
			.where("kind", "=", "google_deleted")
			.executeTakeFirstOrThrow();
		google.edit(resourceName, { ...saved });
		await expect(
			answerReviewItem(
				ctx,
				item.id,
				{ action: "google_deleted", decision: "recreate", resourceName },
				"owner",
			),
		).rejects.toMatchObject({ code: "conflict" });
		expect((await status()).conflicts).toBe(0);
		expect(await send()).toMatchObject({ created: 0, unchanged: 1 });
	});
});

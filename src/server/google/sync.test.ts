import { createWriteStream } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { signedInApp, type TestClient } from "../../../test/helpers/http.ts";
import { person, wangDaming } from "../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { useMockUpstream, waitFor } from "../../../tools/mock-upstream/testkit.ts";
import { googleConflictSchema } from "../../shared/google.ts";
import { newId } from "../../shared/ids.ts";
import { createApiToken } from "../auth/tokens.ts";
import { restoreInstallationBackup, writeInstallationBackup } from "../domain/backup.ts";
import { archivePerson } from "../domain/lifecycle.ts";
import { mergePeople, undoMergePeople } from "../domain/merge.ts";
import { savePerson } from "../domain/people.ts";
import { answerReviewItem } from "../domain/review-actions.ts";
import { readSetting, writeSetting } from "../domain/settings.ts";
import { bulkTag, createTag, deleteTag, mergeTags, updateTag } from "../domain/tags.ts";
import { getJob } from "../jobs/queue.ts";
import { cancelSend, dailySend, googleStatus, googleWorker, queueSend } from "./jobs.ts";
import { peopleApi } from "./people.ts";

describe("Google Contacts", () => {
	const mock = useMockUpstream();
	let runtime: TestRuntime;
	let client: TestClient;
	let clock = Date.now();
	const credentials = { clientId: "local-client-id", clientSecret: "local-client-secret" };
	const post = { method: "POST" };
	const start = { ...post, body: JSON.stringify(credentials) };
	const control = () => mock().control;
	const calls = (path: string) => control().requests.filter((r) => r.path.endsWith(path));
	const status = () => googleStatus(runtime.ctx);
	beforeEach(async () => {
		runtime = await createTestRuntime(
			{ MYNETWORK_PUBLIC_URL: "http://localhost/", MYNETWORK_TEST_GOOGLE_ORIGIN: mock().url },
			{ now: () => new Date(clock) },
		);
		client = await signedInApp(runtime);
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		await runtime.dispose();
	});
	async function authorization(reuse = false) {
		const response = await client.request(
			"/api/google/start",
			reuse ? { ...post, body: "null" } : start,
		);
		expect(response.status).toBe(200);
		const { url } = z.object({ url: z.string() }).parse(await response.json());
		const redirect = await client.request(url);
		const target = new URL(redirect.headers.get("location") ?? "");
		expect(target.searchParams.get("scope")).toBe(
			"openid email https://www.googleapis.com/auth/contacts",
		);
		expect(target.searchParams.get("code_challenge_method")).toBe("S256");
		expect(target.searchParams.get("redirect_uri")).toBe("http://localhost/api/google/callback");
		expect(target.href).not.toContain(credentials.clientSecret);
		const approved = await fetch(target, { redirect: "manual" });
		const callback = new URL(approved.headers.get("location") ?? "");
		return callback.pathname + callback.search;
	}
	async function connect() {
		const callback = await authorization();
		const response = await client.request(callback);
		expect(response.status, await response.text()).toBe(302);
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
		"never repeats a create after HTTP %i and keeps the pending marker",
		async (code) => {
			await connect();
			await seed();
			control().enqueue({}, {}, { status: code, retryAfterSeconds: 0 });
			expect(await send()).toMatchObject({ failed: 1, httpStatus: code });
			expect(calls("batchCreateContacts")).toHaveLength(1);
			expect(await status()).toMatchObject({ pending: 1, linkEmail: "me@example.com" });
			await expect(queueSend(runtime.ctx)).rejects.toMatchObject({ code: "conflict" });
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
		control().google.edit(original.resource_name, { phoneNumbers: [{ value: "123" }] });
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
		expect(calls("batchGet")).toHaveLength(2);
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
		await updateTag(runtime.ctx, tag.id, { ...tag, name: "South" }, "owner");
		expect(await send()).toMatchObject({ unchanged: 2, updated: 0, conflicts: 0 });
		expect(groupWrites()).toHaveLength(1);
		expect(calls("batchUpdateContacts")).toHaveLength(0);
		expect(userGroups()).toEqual([
			{ ...group, name: "South", clientData: [marker(tag.id), other] },
		]);
		for (const contact of google.contacts.values())
			expect(contact.memberships).toContainEqual(label);
		// A later field edit exercises the saved remote hash against Google's new etag.
		await runtime.ctx.db
			.updateTable("person")
			.set({ note: "edited" })
			.where("id", "=", person_id)
			.execute();
		expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
		expect(google.contacts.get(resource_name)?.memberships).toEqual([myContacts, label, star]);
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
		await updateTag(runtime.ctx, tag.id, { ...tag, name: "After" }, "owner");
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
		await updateTag(runtime.ctx, tag.id, { ...tag, name: target.name }, "owner");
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
		await updateTag(runtime.ctx, tag.id, { ...tag, name: "Second" }, "owner");
		control().enqueue({}, {}, { delayMs: 300 });
		const running = send();
		await waitFor(() => groupWrites().length === 1);
		const target = control().google.addGroup("Second", [other]);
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
	it("changes the outbound hash when a replacement tag reuses the same Google group", async () => {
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
		expect(after.fields_hash).not.toBe(before.fields_hash);
		expect(after.remote_hash).toBe(before.remote_hash);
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
		await updateTag(runtime.ctx, b.id, { ...b, name: "West" }, "owner");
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
		await send();
		const google = control().google;
		const { resource_name } = await firstLink();
		const keep = google.addGroup("Personal");
		google.edit(resource_name, { phoneNumbers: [{ value: "123" }] });
		await deleteTag(runtime.ctx, tag.id, "owner");
		expect(await send()).toMatchObject({ conflicts: 1 });
		const row = await question();
		const payload = googleConflictSchema.parse(JSON.parse(row.payload_json));
		expect(payload.mine.labels).toEqual(["Current"]);
		expect(payload.google.labels).toEqual(["Current", "Former"]);
		google.edit(resource_name, {
			memberships: [star, ...userGroups().map((g) => membership(g.resourceName))],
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
			myContacts,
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
		google.edit(resource_name, { phoneNumbers: [{ value: "555-0123" }] });
		await ctx.db.updateTable("person").set({ note: "two" }).execute();
		expect(await send()).toMatchObject({ updated: 0, conflicts: 1 });
		const row = await question();
		const payload = googleConflictSchema.parse(JSON.parse(row.payload_json));
		expect(payload.google).toMatchObject({ phones: ["555-0123"], labels: [] });
		expect(payload.mine.labels).toEqual([]);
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
		control().google.edit(resource_name, { phoneNumbers: [{ value: "555-0123" }] });
		await runtime.ctx.db.updateTable("person").set({ note: "new" }).execute();
		expect(await send()).toMatchObject({ conflicts: 1 });
		const reverted = control().google.edit(resource_name, { phoneNumbers: [] });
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
		control().enqueue({}, {}, {}, { delayMs: 300 });
		const running = send();
		await waitFor(() => calls("batchUpdateContacts").length === 1);
		const memberships = [
			membership("contactGroups/myContacts"),
			membership("contactGroups/starred"),
		];
		control().google.edit(resource_name, { memberships });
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
		control().enqueue({}, {}, {}, { delayMs: 300 });
		const running = send();
		await waitFor(() => calls("batchUpdateContacts").length === 1);
		control().google.edit(resource_name, { biographies: [{ value: "concurrent" }] });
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
		expect(refreshed.mine.labels).toEqual(["Fresh"]);
		expect(userGroups().map((g) => g.name)).toEqual([]);
		expect((await answer(refreshed.hash, refreshed.etag)).item.status).toBe("resolved");
		expect(google.contacts.get(resource_name)).toMatchObject({
			biographies: [{ value: "theirs" }],
			memberships: [myContacts],
		});
		expect(userGroups().map((g) => g.name)).toEqual(["Fresh"]);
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
					body: JSON.stringify({ tagIds: [], daily: true }),
				})
			).status,
		).toBe(400);
		expect(
			(
				await client.request("/api/google/options", {
					method: "PUT",
					body: JSON.stringify({ tagIds, daily: false }),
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
		).toBe(204);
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
		control().enqueue({}, {}, { delayMs: 160 });
		const work = googleWorker(ctx);
		work.start();
		await waitFor(() => calls("batchCreateContacts").length === 1);
		await cancelSend(ctx);
		await work.idle();
		await work.stop();
		expect((await status()).last).toMatchObject({ cancelled: true, created: 200 });
		await dailySend(ctx);
		expect((await status()).active).toBe(false);
		await ctx.db.updateTable("person").set({ note: "edited" }).execute();
		control().enqueue({}, {}, { delayMs: 150 });
		await queueSend(ctx);
		work.start();
		await waitFor(() => calls("batchGet").length === 1);
		await work.stop();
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
});

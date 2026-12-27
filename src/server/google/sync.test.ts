import { createWriteStream } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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
		expect(target.searchParams.get("scope")).toBe("https://www.googleapis.com/auth/contacts");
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
		expect((await status()).email).toBeNull();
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
			for (const path of ["start", "send", "cancel", "disconnect"])
				expect((await client.anonymous(`/api/google/${path}`, { ...start, headers })).status).toBe(
					403,
				);
		}
	});
	it("stores only encrypted credentials, accepts an optional email and disconnects despite failed revocation", async () => {
		control().enqueue({}, { value: { email: "me@example.com" } });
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
		control().enqueue({}, { body: "malformed" });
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
		expect(control().google.groups.size).toBe(2);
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
		control().enqueue({}, { delayMs: 160 });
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
		control().enqueue({}, { delayMs: 150 });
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
					connected: same,
					reconnect: !same,
				});
			} finally {
				await target.dispose();
			}
		},
	);
});

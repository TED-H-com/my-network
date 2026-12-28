import { inspect } from "node:util";
import { expect, it } from "vitest";
import { googleCredentials, googleFixture } from "../../../test/helpers/google.ts";
import { person } from "../../../test/helpers/people.ts";
import { editUpstreamResponse } from "../../../test/helpers/upstream-response.ts";
import { held, rejection } from "../../../tools/mock-upstream/testkit.ts";
import { savePerson } from "../domain/people.ts";
import { readSetting } from "../domain/settings.ts";
import { createTag } from "../domain/tags.ts";
import { getJob } from "../jobs/queue.ts";
import { createLogger } from "../log.ts";
import { googleWorker, queueReceive, queueSend } from "./jobs.ts";
import { exclusiveGoogle } from "./lease.ts";
import { refreshGoogle } from "./oauth.ts";
import { peopleApi } from "./people.ts";
import { googleRequest } from "./transport.ts";

const google = googleFixture();
const malformed = {
	code: "upstream_failed",
	message: "Google returned an incomplete response",
	details: { reason: "malformed" },
};

// Keep the credentials actually issued during each exchange out of all diagnostics.
async function intercept(edit: Parameters<typeof editUpstreamResponse>[1]) {
	const { ctx, url, control } = google();
	const logs: string[] = [];
	const secrets = [googleCredentials.clientSecret];
	ctx.log = createLogger("debug", (line) => logs.push(line));
	ctx.config.googleTestOrigin = await editUpstreamResponse(
		url,
		edit === "truncate"
			? edit
			: (body, ...rest) => {
					for (const field of ["refresh_token", "access_token", "id_token"]) {
						const value = body[field];
						if (typeof value === "string") secrets.push(value);
					}
					edit(body, ...rest);
				},
	);
	return (...values: unknown[]) => {
		const shown = inspect(values, { depth: null }) + logs.join("");
		for (const secret of [
			...secrets,
			...control.google.access.keys(),
			...control.google.refresh.keys(),
		])
			expect(shown).not.toContain(secret);
	};
}

it.each([true, false])(
	"does not store or revoke a missing refresh token (verified email %s)",
	async (verified) => {
		const { ctx, client, authorizationPath, control } = google();
		control.google.emailVerified = verified;
		const callback = await authorizationPath();
		const safe = await intercept((body) => {
			delete body.refresh_token;
		});
		const response = await client.request(callback);
		expect(response.status).toBe(verified ? 502 : 409);
		const result = await response.json();
		expect(result).toEqual({
			error: verified
				? malformed
				: {
						code: "not_configured",
						message: "Add the email scope under Data Access, then connect Google again.",
						details: { reason: "google_email" },
					},
		});
		expect(control.requests.map((r) => r.path)).toEqual(["/o/oauth2/v2/auth", "/token"]);
		const auth = await readSetting(ctx.db, "googleAuth");
		expect(auth).toMatchObject({ email: null, refreshEncrypted: null, clientEncrypted: null });
		safe(result, auth);
	},
);

it("fails a receive without disconnecting or sending a blank access token", async () => {
	const { ctx, connect, control } = google();
	await connect();
	const before = await readSetting(ctx.db, "googleAuth");
	const safe = await intercept((body) => {
		delete body.access_token;
	});
	const { id } = await queueReceive(ctx);
	await ctx.db.updateTable("job").set({ max_attempts: 1 }).where("id", "=", id).execute();
	await googleWorker(ctx).idle();
	const job = await getJob(ctx.db, id);
	const run = await readSetting(ctx.db, "googleRun");
	expect(job).toMatchObject({ status: "failed", lastError: malformed.message, result: null });
	expect(run.lastReceive).toMatchObject({
		jobId: id,
		failed: 1,
		error: malformed.code,
		httpStatus: null,
		changed: 0,
	});
	expect(await readSetting(ctx.db, "googleAuth")).toEqual(before);
	expect(control.requests.map((r) => r.path)).toEqual(["/o/oauth2/v2/auth", "/token", "/token"]);
	const error = await rejection(refreshGoogle(ctx));
	expect(error).toMatchObject(malformed);
	safe(error, job, run);
});

it("treats an omitted method as a lease-bound read and rejects truncated JSON", async () => {
	const { ctx, connect, control, advance } = google();
	await connect();
	const token = await refreshGoogle(ctx);
	const safe = await intercept("truncate");
	const lease = () =>
		ctx.db
			.selectFrom("auth_secret")
			.select("updated_at")
			.where("key", "=", "google_busy")
			.executeTakeFirstOrThrow();
	await exclusiveGoogle(ctx, async () => {
		const initial = await lease();
		advance(1000);
		const error = await rejection(
			googleRequest(
				`${ctx.config.googleTestOrigin}/v1/contactGroups`,
				{ headers: { authorization: `Bearer ${token}` } },
				[token],
			),
		);
		expect(error).toMatchObject(malformed);
		expect(await lease()).toEqual(initial);
		expect(control.requests.at(-1)).toMatchObject({ method: "GET", responseStatus: 200 });
		safe(error);
	});
});

it("follows the encoded next token to find a managed group on the second page", async () => {
	const { ctx, control, connect } = google();
	await connect();
	const first = control.google.addGroup("台北");
	const second = control.google.addGroup("晶片", [{ key: "myNetworkTag", value: "chips" }]);
	const tokens: (string | null)[] = [];
	await intercept((body, url) => {
		if (url.pathname !== "/v1/contactGroups") return;
		tokens.push(url.searchParams.get("pageToken"));
		const groups = body.contactGroups as { name: string }[];
		body.contactGroups = groups.filter(
			(g) => g.name === (tokens.length === 1 ? first.name : second.name),
		);
		if (tokens.length === 1) body.nextPageToken = "p+2/=";
	});
	const labels = await peopleApi(ctx).labels();
	expect(tokens).toEqual([null, "p+2/="]);
	expect(labels.names.get(first.resourceName)).toBe(first.name);
	expect(labels.resources(["chips"])).toEqual([second.resourceName]);
});

it("retains the listed etag when a rename omits it and a second marker write is refused", async () => {
	const { ctx, control, connect } = google();
	await connect();
	const tag = await createTag(ctx, { name: "晶片", category: "industry" }, "owner");
	const group = control.google.addGroup("舊名", [
		{ key: "myNetworkTag", value: tag.id },
		{ key: "myNetworkTag", value: "retired" },
	]);
	const etag = group.etag;
	const safe = await intercept((body, _, method) => {
		if (method === "PUT") delete body.etag;
	});
	control.enqueue({}, {}, {}, { hold: "mark" });
	const failed = rejection(peopleApi(ctx).labels([tag.id]));
	try {
		await held(control, "mark");
		expect(control.requests.at(-1)).toMatchObject({
			method: "PUT",
			body: {
				contactGroup: { etag, resourceName: group.resourceName },
				updateGroupFields: "clientData",
			},
		});
	} finally {
		control.release("mark");
	}
	const error = await failed;
	expect(error).toMatchObject({
		code: "upstream_failed",
		message: "Google Contacts rejected the request (HTTP 400).",
		details: { upstreamCode: "failedPrecondition" },
	});
	expect(group.name).toBe(tag.name);
	expect(group.clientData).toHaveLength(2);
	safe(error);
});

it("refuses a group create without a resource name and recovers the marker on the next read", async () => {
	const { ctx, control, connect } = google();
	await connect();
	const tag = await createTag(ctx, { name: "晶片", category: "industry" }, "owner");
	const safe = await intercept((body, url, method) => {
		if (url.pathname === "/v1/contactGroups" && method === "POST") delete body.resourceName;
	});
	const error = await rejection(peopleApi(ctx).labels([tag.id]));
	expect(error).toMatchObject(malformed);
	const labels = await peopleApi(ctx).labels([tag.id]);
	expect(labels.names.get(labels.resources([tag.id])[0] as string)).toBe(tag.name);
	expect(
		control.requests.filter((r) => r.path === "/v1/contactGroups" && r.method === "POST"),
	).toHaveLength(1);
	safe(error);
});

it("leaves the agreement intact when Google commits an update but omits updateResult", async () => {
	const { ctx, connect, control } = google();
	await connect();
	const { id } = await savePerson(
		ctx,
		null,
		{ edit: person({ local: "王大明" }), baseUpdatedAt: null },
		"owner",
	);
	const worker = googleWorker(ctx);
	await queueSend(ctx);
	await worker.idle();
	const link = () =>
		ctx.db
			.selectFrom("google_link")
			.selectAll()
			.where("person_id", "=", id)
			.executeTakeFirstOrThrow();
	const before = await link();
	await ctx.db.updateTable("person").set({ nickname: "小明" }).where("id", "=", id).execute();
	const safe = await intercept((body) => {
		delete body.updateResult;
	});
	const job = await queueSend(ctx);
	await worker.idle();
	const summary = await getJob(ctx.db, job.id);
	expect(summary).toMatchObject({
		status: "done",
		result: { error: malformed.code, failed: 1, updated: 0, httpStatus: null },
	});
	expect((await readSetting(ctx.db, "googleRun")).last).toEqual(summary.result);
	expect(await link()).toEqual(before);
	expect(control.google.contacts.get(before.resource_name)).toMatchObject({
		nicknames: [{ value: "小明" }],
	});
	const api = peopleApi(ctx);
	const remote = await api.lookup(before.resource_name);
	if (!remote) throw new Error("Expected the updated Google contact");
	const error = await rejection(api.update([{ remote, fields: remote.fields }]));
	expect(error).toMatchObject(malformed);
	safe(error, summary);
});

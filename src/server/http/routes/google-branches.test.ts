import { expect, it } from "vitest";
import { googleFixture } from "../../../../test/helpers/google.ts";
import { readSetting } from "../../domain/settings.ts";
import { googleWorker } from "../../google/jobs.ts";
import { exclusiveGoogle } from "../../google/lease.ts";
import { getJob } from "../../jobs/queue.ts";

const google = googleFixture();
const post = { method: "POST" };
const navigate = { headers: { "sec-fetch-mode": "navigate" } };

it("queues a receive and cancels it before any Google read", async () => {
	const { ctx, client, connect, control } = google();
	await connect();
	const count = control.requests.length;
	const response = await client.request("/api/google/receive", post);
	expect(response.status).toBe(202);
	const { id, created } = (await response.json()) as { id: string; created: boolean };
	expect(created).toBe(true);
	expect(await getJob(ctx.db, id)).toMatchObject({
		kind: "google_receive",
		status: "queued",
		payload: null,
	});
	expect((await client.request("/api/google/cancel", post)).status).toBe(204);
	expect((await getJob(ctx.db, id)).payload).toBe("cancel");
	await googleWorker(ctx).idle();
	const job = await getJob(ctx.db, id);
	expect(job).toMatchObject({
		status: "done",
		lastError: "",
		result: { jobId: id, cancelled: true, failed: 0, changed: 0, deleted: 0, error: null },
	});
	expect((await readSetting(ctx.db, "googleRun")).lastReceive).toEqual(job.result);
	expect(control.requests).toHaveLength(count);
});

it("rejects missing state at either redirect without consuming the pending grant", async () => {
	const { client, authorizationPath, control } = google();
	const valid = await authorizationPath();
	for (const path of ["/api/google/authorize", "/api/google/callback?code=untrusted"]) {
		const response = await client.request(path);
		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({
			error: { code: "bad_request", message: "Invalid or expired Google authorization." },
		});
	}
	expect(control.requests.map((r) => r.path)).toEqual(["/o/oauth2/v2/auth"]);
	expect((await client.request(valid)).status).toBe(302);
});

it.each(["busy", "email", "failed"])(
	"redirects a browser to the %s authorization notice without credentials",
	async (reason) => {
		const { client, authorizationPath, control, ctx } = google();
		control.google.emailVerified = reason !== "email";
		const path = await authorizationPath();
		const callback = () =>
			client.request(reason === "failed" ? "/api/google/callback" : path, navigate);
		const result = reason === "busy" ? await exclusiveGoogle(ctx, callback) : await callback();
		expect(result.status).toBe(302);
		expect(result.headers.get("location")).toBe(`/settings?section=google&authorization=${reason}`);
		expect(await result.text()).toBe("");
		expect((await readSetting(ctx.db, "googleAuth")).refreshEncrypted).toBeNull();
		expect(control.requests.slice(1).map((r) => r.path)).toEqual(
			reason === "email" ? ["/token", "/revoke"] : [],
		);
	},
);

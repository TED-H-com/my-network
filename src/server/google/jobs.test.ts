import { afterEach, expect, it, vi } from "vitest";
import { googleFixture } from "../../../test/helpers/google.ts";
import { person } from "../../../test/helpers/people.ts";
import { localDate } from "../../shared/ids.ts";
import { savePerson } from "../domain/people.ts";
import * as settings from "../domain/settings.ts";
import { findActiveJob, getJob } from "../jobs/queue.ts";
import {
	dailySend,
	googleStatus,
	googleWorker,
	queueReceive,
	queueSend,
	startGoogleWorker,
} from "./jobs.ts";

const google = googleFixture();
afterEach(() => {
	vi.restoreAllMocks();
});

it("keeps confirmed creates when a settings read fails through the final attempt", async () => {
	const { ctx, connect, control, advance } = google();
	await connect();
	const edit = person({ local: "王大明", latin: "David Wang" });
	await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
	const { id } = await queueSend(ctx);
	const worker = googleWorker(ctx);
	// Fail the first read after commit and all ordinary reads on retry. The final
	// failure record has a private connection on SQLite and a transaction on Postgres.
	let failed = false;
	const read = settings.readSetting;
	const reads = vi.spyOn(settings, "readSetting").mockImplementation(async (db, key) => {
		const value = await read(db, key);
		if (
			key === "googleRun" &&
			"last" in value &&
			value.last?.created &&
			(!failed || db === ctx.db)
		) {
			failed = true;
			throw new Error("Google settings unavailable");
		}
		return value;
	});
	for (let attempt = 1; attempt <= 4; attempt++) {
		await worker.idle();
		const job = await getJob(ctx.db, id);
		expect(job).toMatchObject({ attempts: attempt, status: attempt === 4 ? "failed" : "queued" });
		advance(Date.parse(job.runAfter) - ctx.now().getTime());
	}
	reads.mockRestore();
	expect(await googleStatus(ctx)).toMatchObject({
		active: false,
		pending: 0,
		linkEmail: control.google.email,
		last: { jobId: id, created: 1, error: "internal" },
	});
	expect(control.requests.filter((r) => r.path === "/v1/people:batchCreateContacts")).toHaveLength(
		1,
	);
});

async function enableDaily() {
	const { ctx, connect } = google();
	await connect();
	await settings.writeSetting(ctx.db, ctx.now().toISOString(), "googleOptions", {
		daily: true,
		tagIds: null,
	});
	return ctx;
}

it.each(["receive", "send"])(
	"leaves today available for the next daily check while a manual %s is queued",
	async (kind) => {
		const ctx = await enableDaily();
		const day = () => localDate(ctx.config.timeZone, ctx.now());
		const yesterday = day();
		await dailySend(ctx);
		const worker = googleWorker(ctx);
		await worker.idle();
		google().advance(86400000);

		const manual = await (kind === "receive" ? queueReceive(ctx) : queueSend(ctx));
		await dailySend(ctx);
		const send = await findActiveJob(ctx.db, "google_send");
		expect(send?.id).toBe(kind === "send" ? manual.id : undefined);
		expect((await settings.readSetting(ctx.db, "googleRun")).dailyDay).toBe(yesterday);

		await worker.idle();
		google().advance(60000);
		await dailySend(ctx);
		expect(await findActiveJob(ctx.db, "google_send")).toMatchObject({ payload: "daily" });
		expect((await settings.readSetting(ctx.db, "googleRun")).dailyDay).toBe(day());
	},
);

it("wakes the worker only when the daily check queues a new job", async () => {
	const ctx = await enableDaily();
	const wake = vi.fn();
	ctx.events.subscribe((event) => {
		if (event.type === "job") wake();
	});
	await dailySend(ctx);
	expect(wake).toHaveBeenCalledOnce();
	await dailySend(ctx);
	expect(wake).toHaveBeenCalledOnce();
});

it("reports a failed daily scheduling check and still shuts down cleanly", async () => {
	const { ctx, close } = google();
	const warning = vi.spyOn(ctx.log, "warn");
	vi.spyOn(settings, "readSetting").mockRejectedValueOnce(new Error("Settings unavailable"));
	startGoogleWorker(ctx);
	await close();
	expect(warning).toHaveBeenCalledWith("Could not schedule Google Contacts");
});

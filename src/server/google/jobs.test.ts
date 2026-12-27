import { afterEach, expect, it, vi } from "vitest";
import { googleFixture } from "../../../test/helpers/google.ts";
import { person } from "../../../test/helpers/people.ts";
import { savePerson } from "../domain/people.ts";
import * as settings from "../domain/settings.ts";
import { getJob } from "../jobs/queue.ts";
import { googleStatus, googleWorker, queueSend, startGoogleWorker } from "./jobs.ts";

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

it("reports a failed daily scheduling check and still shuts down cleanly", async () => {
	const { ctx, close } = google();
	const warning = vi.spyOn(ctx.log, "warn");
	vi.spyOn(settings, "readSetting").mockRejectedValueOnce(new Error("Settings unavailable"));
	startGoogleWorker(ctx);
	await close();
	expect(warning).toHaveBeenCalledWith("Could not schedule Google Contacts");
});

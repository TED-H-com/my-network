import { AppError } from "../../shared/errors.ts";
import type { GoogleStatus } from "../../shared/google.ts";
import { localDate } from "../../shared/ids.ts";
import type { AppContext } from "../context.ts";
import { readSetting, writeSetting } from "../domain/settings.ts";
import { enqueueJob, findActiveJob } from "../jobs/queue.ts";
import { createJobWorker } from "../jobs/worker.ts";
import { redirectUri } from "./oauth.ts";
import { exclusiveGoogle, runSend } from "./sync.ts";

const kind = "google_send";
export async function googleStatus(ctx: AppContext): Promise<GoogleStatus> {
	const [auth, options, run, active, conflicts] = await Promise.all([
		readSetting(ctx.db, "googleAuth"),
		readSetting(ctx.db, "googleOptions"),
		readSetting(ctx.db, "googleRun"),
		findActiveJob(ctx.db, kind),
		ctx.db
			.selectFrom("review_item")
			.select((eb) => eb.fn.countAll().as("count"))
			.where("kind", "=", "google_conflict")
			.where("status", "=", "open")
			.executeTakeFirstOrThrow(),
	]);
	return {
		redirectUri: redirectUri(ctx),
		configured: !!auth.clientEncrypted,
		connected: !!auth.refreshEncrypted,
		reconnect: auth.reconnect,
		email: auth.email,
		options,
		active: !!active,
		conflicts: Number(conflicts.count),
		...run,
	};
}
export async function queueSend(ctx: AppContext, retry = false) {
	const state = await googleStatus(ctx);
	if (!state.connected) throw new AppError("not_configured", "Connect Google Contacts first.");
	if (state.pending && !state.active) {
		if (!retry)
			throw new AppError(
				"conflict",
				"Check interrupted creates in Google Contacts before retrying in Settings.",
			);
		await writeSetting(ctx.db, ctx.now().toISOString(), "googleRun", {
			last: state.last,
			pending: 0,
		});
	}
	const job = await enqueueJob(ctx.db, ctx.now().toISOString(), {
		kind,
		dedupeKey: kind,
		payload: null,
	});
	ctx.events.publish({ type: "job" });
	return job;
}
export async function cancelSend(ctx: AppContext) {
	await ctx.db
		.updateTable("job")
		.set({ payload_json: JSON.stringify("cancel") })
		.where("kind", "=", kind)
		.where("status", "in", ["queued", "running"])
		.execute();
	ctx.events.publish({ type: "job" });
}
export function googleWorker(ctx: AppContext) {
	return createJobWorker(
		ctx,
		{ [kind]: async (_, run) => exclusiveGoogle(ctx, () => runSend(ctx, run)) },
		{ concurrency: 1 },
	);
}

export async function dailySend(ctx: AppContext) {
	const options = await readSetting(ctx.db, "googleOptions");
	if (!options.daily) return;
	const status = await googleStatus(ctx);
	if (status.active || status.pending || !status.connected) return;
	const zone = ctx.config.timeZone;
	if (!status.last || localDate(zone, new Date(status.last.at)) < localDate(zone, ctx.now()))
		await queueSend(ctx);
}
export function startGoogleWorker(ctx: AppContext) {
	const worker = googleWorker(ctx);
	let checking: Promise<void> | undefined;
	const tick = () => {
		checking ??= dailySend(ctx)
			.catch(() => ctx.log.warn("Could not schedule Google Contacts"))
			.finally(() => {
				checking = undefined;
			});
	};
	const timer = setInterval(tick, 60000).unref();
	ctx.onClose(async () => {
		clearInterval(timer);
		await checking;
		await worker.stop();
	});
	worker.start();
	tick();
}

import { setTimeout as wait } from "node:timers/promises";
import type { Command } from "commander";
import { checkStoppedPerson } from "../../server/entity-ids.ts";
import {
	googleStatus,
	googleWorker,
	queueReceive,
	queueSend,
	receiveNotes,
} from "../../server/google/jobs.ts";
import { sendAgainGoogle } from "../../server/google/sync.ts";
import { getJob } from "../../server/jobs/queue.ts";
import { AppError } from "../../shared/errors.ts";
import {
	type GoogleReceive,
	googleReceiveSchema,
	googleResultSchema,
} from "../../shared/google.ts";
import { dataOption, type Installation, out, withRuntime } from "../common.ts";

type Options = Installation & { json?: boolean };

const sendAgainMessages = {
	resume: "Sending resumed. The next send will compare changes with the existing Google contact.",
	create: "The next send will create a new Google contact.",
	new: "The sync record was cleared. The next send will create a new Google contact. The old contact and its details stay in Google until you delete it there.",
};

function receiveSummary(result: GoogleReceive, zone: string) {
	out(`Changed: ${result.changed}  Deleted: ${result.deleted}  Failed: ${result.failed}`);
	for (const note of receiveNotes(result, zone)) out(note);
	if (result.cancelled) out("Cancelled");
	if (result.error) out(result.message ?? result.error);
}

export function googleCommands(program: Command) {
	const google = program.command("google").description("Google Contacts · Google 聯絡人");
	google
		.command("status")
		.description("Show connection and last sync results · 顯示連線與上次同步結果")
		.addOption(dataOption())
		.option("--json", "print status as JSON")
		.action((options: Options) =>
			withRuntime(options, async (ctx) => {
				const state = await googleStatus(ctx);
				if (options.json) return out(JSON.stringify(state));
				out(`Account: ${state.email ?? (state.reconnect ? "reconnect required" : "disconnected")}`);
				if (state.accountMismatch)
					out(`Sync paused. Links belong to ${state.linkEmail ?? "an unknown account"}.`);
				else if (!state.connected && state.linkEmail) out(`Linked account: ${state.linkEmail}`);
				out(
					`Sync: ${state.active ? "running" : "idle"}  Pending: ${state.pending}  Conflicts: ${state.conflicts}  Stopped: ${state.stopped}`,
				);
				if (state.importPreview)
					out(
						`Pending Google import preview: ${state.importPreview.count} · ${state.importPreview.at}`,
					);
				const { last, lastReceive } = state;
				out(`Last receive: ${lastReceive?.at ?? "never"}`);
				if (lastReceive) receiveSummary(lastReceive, ctx.config.timeZone);
				out(`Last send: ${last?.at ?? "never"}`);
				if (last) {
					out(
						`Created: ${last.created}  Updated: ${last.updated}  Unchanged: ${last.unchanged}  Skipped: ${last.skipped}  Conflicts: ${last.conflicts}  Failed: ${last.failed}`,
					);
					if (last.cancelled) out("Cancelled");
					if (last.error) out(last.message ?? last.error);
				}
			}),
		);
	google
		.command("send-again <person>")
		.description("Resume sending a stopped person by ID · 依聯絡人 ID 恢復傳送")
		.addOption(dataOption())
		.option("--json", "print the outcome as JSON")
		.action((personId: string, options: Options) =>
			withRuntime(options, async (ctx) => {
				checkStoppedPerson(personId);
				const result = await sendAgainGoogle(ctx, { personId });
				if (options.json) return out(JSON.stringify(result));
				out(sendAgainMessages[result.outcome]);
			}),
		);
	for (const direction of ["send", "receive"] as const) {
		const receive = direction === "receive";
		const command = google
			.command(direction)
			.description(
				receive
					? "Receive changes for Review · 接收 Google 變更以供確認"
					: "Send selected contacts now · 立即傳送選取的聯絡人",
			)
			.addOption(dataOption());
		if (receive) command.option("--json", "print result as JSON");
		command.action((options: Options) =>
			withRuntime(options, async (ctx) => {
				const { id } = await (receive ? queueReceive(ctx) : queueSend(ctx));
				const worker = googleWorker(ctx);
				ctx.onClose(() => worker.stop());
				await worker.idle();
				let job = await getJob(ctx.db, id);
				while (job.status === "running" || job.status === "queued") {
					await wait(200);
					await worker.idle();
					job = await getJob(ctx.db, id);
				}
				if (receive) {
					const status = await googleStatus(ctx);
					if (job.status === "failed" && status.lastReceive?.jobId !== id)
						throw new AppError("upstream_failed", job.lastError);
					const result = googleReceiveSchema.parse(job.result ?? status.lastReceive);
					if (options.json) out(JSON.stringify(result));
					else receiveSummary(result, ctx.config.timeZone);
					if (result.error) process.exitCode = 1;
					return;
				}
				if (job.status === "failed") throw new AppError("upstream_failed", job.lastError);
				const result = googleResultSchema.parse(job.result);
				out(JSON.stringify(result));
				if (result.error) process.exitCode = 1;
			}),
		);
	}
}

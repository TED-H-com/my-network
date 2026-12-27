import { setTimeout as wait } from "node:timers/promises";
import type { Command } from "commander";
import { googleStatus, googleWorker, queueSend } from "../../server/google/jobs.ts";
import { sendAgainGoogle } from "../../server/google/sync.ts";
import { getJob } from "../../server/jobs/queue.ts";
import { AppError } from "../../shared/errors.ts";
import { googleResultSchema } from "../../shared/google.ts";
import { dataOption, type Installation, out, withRuntime } from "../common.ts";

type Options = Installation & { json?: boolean };

export function googleCommands(program: Command) {
	const google = program.command("google").description("Google Contacts · Google 聯絡人");
	google
		.command("status")
		.description("Show connection and last send · 顯示連線與上次傳送結果")
		.addOption(dataOption())
		.option("--json", "print status as JSON")
		.action((options: Options) =>
			withRuntime(options, async (ctx) => {
				const state = await googleStatus(ctx);
				if (options.json) return out(JSON.stringify(state));
				out(`Account: ${state.email ?? (state.reconnect ? "reconnect required" : "disconnected")}`);
				if (state.accountMismatch)
					out(`Sending paused. Links belong to ${state.linkEmail ?? "an unknown account"}.`);
				else if (!state.connected && state.linkEmail) out(`Linked account: ${state.linkEmail}`);
				out(
					`Sending: ${state.active ? "running" : "idle"}  Pending: ${state.pending}  Conflicts: ${state.conflicts}  Stopped: ${state.stopped}`,
				);
				const { last } = state;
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
				const result = await sendAgainGoogle(ctx, { personId });
				if (options.json) return out(JSON.stringify(result));
				out(
					result.outcome === "resume"
						? "Sending resumed. The next send will compare changes with the existing Google contact."
						: "The next send will create a new Google contact.",
				);
			}),
		);
	google
		.command("send")
		.description("Send selected contacts now · 立即傳送選取的聯絡人")
		.addOption(dataOption())
		.action((options: Installation) =>
			withRuntime(options, async (ctx) => {
				const { id } = await queueSend(ctx);
				const worker = googleWorker(ctx);
				ctx.onClose(() => worker.stop());
				await worker.idle();
				let job = await getJob(ctx.db, id);
				while (job.status === "running" || job.status === "queued") {
					await wait(200);
					await worker.idle();
					job = await getJob(ctx.db, id);
				}
				if (job.status === "failed") throw new AppError("upstream_failed", job.lastError);
				const result = googleResultSchema.parse(job.result);
				out(JSON.stringify(result));
				if (result.error) process.exitCode = 1;
			}),
		);
}

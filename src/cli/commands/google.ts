import { setTimeout as wait } from "node:timers/promises";
import type { Command } from "commander";
import { googleStatus, googleWorker, queueSend } from "../../server/google/jobs.ts";
import { getJob } from "../../server/jobs/queue.ts";
import { AppError } from "../../shared/errors.ts";
import { googleResultSchema } from "../../shared/google.ts";
import { dataOption, type Installation, out, withRuntime } from "../common.ts";

export function googleCommands(program: Command) {
	const google = program.command("google").description("Google Contacts · Google 聯絡人");
	google
		.command("status")
		.description("Show connection and last send · 顯示連線與上次傳送結果")
		.addOption(dataOption())
		.action((options: Installation) =>
			withRuntime(options, async (ctx) => out(JSON.stringify(await googleStatus(ctx)))),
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

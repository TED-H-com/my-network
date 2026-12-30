import { once } from "node:events";
import { IncomingMessage, request } from "node:http";
import { json } from "node:stream/consumers";
import { setTimeout as pause } from "node:timers/promises";
import { expect, it } from "vitest";
import { signedInApp } from "../../../test/helpers/http.ts";
import { createTestRuntime } from "../../../test/helpers/runtime.ts";
import { previewImport } from "../domain/import.ts";
import { startServer } from "../main.ts";

it("keeps backup and import uploads open past the idle limit but disconnects ordinary previews", async ({
	onTestFinished,
}) => {
	const runtime = await createTestRuntime();
	onTestFinished(() => runtime.dispose());
	const { cookie } = await signedInApp(runtime);
	await runtime.close();
	const idleTimeoutMs = 2_000;
	const server = await startServer(runtime.config, runtime.storage, { idleTimeoutMs });
	onTestFinished(() => server.close());
	const origin = server.localUrl;

	async function begin(path: string, body: Response) {
		const bytes = Buffer.from(await body.arrayBuffer());
		const upload = request(origin + path, {
			method: "POST",
			agent: false,
			headers: {
				cookie,
				origin,
				"Content-Type": body.headers.get("content-type") ?? "application/zip",
				// Without a length the body limiter buffers a chunked upload before routing.
				"Content-Length": bytes.length,
			},
		});
		// Observe a reset immediately, even while the other requests are still pending.
		const reply = once(upload, "response").then(
			([response]) => response,
			(error: unknown) => error,
		);
		await new Promise<void>((resolve, reject) => {
			upload.write(bytes.subarray(0, 1), (error) => (error ? reject(error) : resolve()));
		});
		return {
			reply,
			async finish() {
				upload.end(bytes.subarray(1));
				const response = await reply;
				if (!(response instanceof IncomingMessage))
					throw new Error(`${path} disconnected`, { cause: response });
				const result = await json(response);
				expect(response.statusCode, path).toBe(200);
				return result;
			},
		};
	}

	const backup = await fetch(`${origin}/api/backup`, { headers: { cookie, origin } });
	expect(backup.status).toBe(200);
	const zip = await backup.arrayBuffer();
	const csv = Buffer.from("Name,Email\nFictional Example,fictional@example.com\n");
	const preview = await previewImport(server.runtime.ctx, csv);
	const contacts = new FormData();
	contacts.set("file", new File([csv], "contacts.csv"));
	const controlBody = new Response(contacts);
	contacts.set("fileSha256", preview.fileSha256);
	contacts.set("decisions", JSON.stringify([{ position: 1, action: "new" }]));
	const wallet = new FormData();
	wallet.set("file", new File([JSON.stringify([{ fn: "Wallet Example" }])], "wallet.json"));

	const inspect = await begin("/api/backup/inspect", new Response(zip));
	const restore = await begin("/api/backup/restore", new Response(zip));
	const apply = await begin("/api/import/apply", new Response(contacts));
	const stage = await begin("/api/import/wallet/preview", new Response(wallet));

	// Start the control last. Its reset tells us a whole idle interval has actually
	// elapsed on this server. Give the other sockets another turn before resuming.
	const started = performance.now();
	const control = await begin("/api/import/preview", controlBody);
	await expect(control.reply).resolves.toMatchObject({ code: "ECONNRESET" });
	expect(performance.now() - started).toBeGreaterThanOrEqual(idleTimeoutMs - 10);
	await pause(100);

	// Finish in order so the restore still has an empty installation to write to.
	expect(await inspect.finish()).toMatchObject({ uploadId: expect.any(String) });
	expect(await restore.finish()).toMatchObject({ rows: { person: 0 } });
	expect(await apply.finish()).toMatchObject({ created: [{ position: 1 }] });
	expect(await stage.finish()).toMatchObject({ summary: { total: 1 } });
});

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect, it } from "vitest";
import { cliStorage, runCli } from "../../../test/helpers/cli.ts";
import { googleFixture } from "../../../test/helpers/google.ts";
import { person, wangDaming } from "../../../test/helpers/people.ts";
import { mergePeople, undoMergePeople } from "../../server/domain/merge.ts";
import { savePerson } from "../../server/domain/people.ts";
import { readSetting, writeSetting } from "../../server/domain/settings.ts";
import { cancelSend, googleWorker, queueReceive, queueSend } from "../../server/google/jobs.ts";
import { disconnectGoogle } from "../../server/google/oauth.ts";
import { createMcpServer } from "../../server/mcp/server.ts";
import { googleCommands } from "./google.ts";

const fixture = googleFixture();
async function google(...args: string[]) {
	const {
		runtime: { dataDir },
		url,
	} = fixture();
	return (
		await runCli(googleCommands, dataDir, ["google", ...args], {
			...cliStorage(dataDir),
			MYNETWORK_TEST_GOOGLE_ORIGIN: url,
			MYNETWORK_PUBLIC_URL: "http://localhost",
		})
	).stdout;
}

it("distinguishes a disconnected account with no history from running and cancelled syncs", async () => {
	const { ctx, connect } = fixture();
	expect(await google("status")).toEqual([
		"Account: disconnected",
		"Sync: idle  Pending: 0  Conflicts: 0  Stopped: 0",
		"Last receive: never",
		"Last send: never",
	]);
	await connect();
	await queueSend(ctx);
	expect(await google("status")).toContain("Sync: running  Pending: 0  Conflicts: 0  Stopped: 0");
	await cancelSend(ctx);
	await googleWorker(ctx).idle();
	await queueReceive(ctx);
	await cancelSend(ctx);
	await googleWorker(ctx).idle();
	const at = ctx.now().toISOString();
	expect((await google("status")).slice(2)).toEqual([
		`Last receive: ${at}`,
		"Changed: 0  Deleted: 0  Failed: 0",
		"Cancelled",
		`Last send: ${at}`,
		"Created: 0  Updated: 0  Unchanged: 0  Skipped: 0  Conflicts: 0  Failed: 0",
		"Cancelled",
	]);
});

it("reports the stored busy explanation after the last send attempt fails", async () => {
	const { ctx, connect } = fixture();
	await connect();
	const { id } = await queueSend(ctx);
	await ctx.db.updateTable("job").set({ attempts: 3 }).where("id", "=", id).execute();
	await ctx.db
		.insertInto("auth_secret")
		.values({ key: "google_busy", value_json: "review", updated_at: ctx.now().toISOString() })
		.execute();
	await googleWorker(ctx).idle();
	expect((await google("status")).at(-1)).toBe(
		"Google Contacts sync is running. Try again when it finishes.",
	);
});

it("names the original account while paused and defers recreating a deleted Google contact", async () => {
	const { ctx, control, connect } = fixture();
	await connect();
	const email = control.google.email;
	const { id } = await savePerson(ctx, null, { edit: wangDaming(), baseUpdatedAt: null }, "owner");
	await queueSend(ctx);
	await googleWorker(ctx).idle();
	await disconnectGoogle(ctx);
	expect(await google("status")).toContain(`Linked account: ${email}`);
	control.google.email = "second@example.com";
	await connect();
	expect((await google("status")).slice(0, 2)).toEqual([
		"Account: second@example.com",
		`Sync paused. Links belong to ${email}.`,
	]);
	const run = await readSetting(ctx.db, "googleRun");
	await writeSetting(ctx.db, ctx.now().toISOString(), "googleRun", { ...run, linkEmail: null });
	expect(await google("status")).toContain("Sync paused. Links belong to an unknown account.");
	await writeSetting(ctx.db, ctx.now().toISOString(), "googleRun", run);
	await disconnectGoogle(ctx);
	control.google.email = email;
	await connect();
	const link = await ctx.db
		.updateTable("google_link")
		.set({ deleted_in_google: 1 })
		.where("person_id", "=", id)
		.returning("resource_name")
		.executeTakeFirstOrThrow();
	control.google.deleteContact(link.resource_name);
	expect(await google("send-again", id)).toEqual([
		"The next send will create a new Google contact.",
	]);
	expect(control.google.contacts.size).toBe(0);
	expect(await ctx.db.selectFrom("google_link").select("person_id").execute()).toEqual([]);
});

it("requests reconnection and prints the send error code when Google rejects the grant", async () => {
	const { ctx, control, connect } = fixture();
	await connect();
	await savePerson(ctx, null, { edit: wangDaming(), baseUpdatedAt: null }, "owner");
	control.enqueue({ status: 400 });
	await queueSend(ctx);
	await googleWorker(ctx).idle();
	const status = await google("status");
	expect(status[0]).toBe("Account: reconnect required");
	expect(status.at(-1)).toBe("not_configured");
});

it.each([false, true])(
	"describes Send again and counts stopped links across HTTP, CLI and MCP (reset %s)",
	async (reset) => {
		const { ctx, client, control, connect } = fixture();
		await connect();
		const add = async (latin: string) =>
			(await savePerson(ctx, null, { edit: person({ latin }), baseUpdatedAt: null }, "owner")).id;
		const id = await add("Alex");
		const other = reset ? await add("Robin") : null;
		if (other) await mergePeople(ctx, id, other, "owner");
		await queueSend(ctx);
		await googleWorker(ctx).idle();
		const { resource_name } = await ctx.db
			.selectFrom("google_link")
			.select("resource_name")
			.where("person_id", "=", id)
			.executeTakeFirstOrThrow();
		if (other) {
			await undoMergePeople(ctx, other, "owner");
			const response = await client.request(`/api/people/${other}`, {
				method: "DELETE",
				body: "{}",
			});
			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({ googleStopped: 1 });
		} else {
			control.google.deleteContact(resource_name);
			await queueReceive(ctx);
			await googleWorker(ctx).idle();
		}
		const [local, remote] = InMemoryTransport.createLinkedPair();
		const server = createMcpServer(ctx, { scope: "read", actor: "token:test" });
		const mcp = new Client({ name: "google-status", version: "1" });
		async function counts(stopped: number, conflicts: number) {
			const expected = { stopped, conflicts };
			expect(await (await client.request("/api/google/status")).json()).toMatchObject(expected);
			expect(JSON.parse((await google("status", "--json")).join(""))).toMatchObject(expected);
			const result = await mcp.callTool({ name: "get_google_sync_status", arguments: {} });
			const [item] = Array.isArray(result.content) ? result.content : [];
			expect(JSON.parse(item.text)).toMatchObject(expected);
		}
		try {
			await server.connect(remote);
			await mcp.connect(local);
			if (!reset) {
				const question = await ctx.db
					.selectFrom("review_item")
					.select("id")
					.where("kind", "=", "google_deleted")
					.where("status", "=", "open")
					.executeTakeFirstOrThrow();
				await counts(0, 1);
				const response = await client.request(`/api/review/${question.id}/answer`, {
					method: "POST",
					body: JSON.stringify({
						action: "google_deleted",
						decision: "stop",
						resourceName: resource_name,
					}),
				});
				expect(response.status).toBe(200);
			}
			await counts(1, 0);
			expect(await (await client.request(`/api/people/${id}`)).json()).toMatchObject({
				googleStoppedResourceName: resource_name,
				googleSyncCleared: reset,
			});
			expect(await (await client.request("/api/google/status")).json()).toMatchObject({
				stoppedContacts: [{ personId: id, googleSyncCleared: reset }],
			});
			if (!reset) control.google.edit(resource_name, { names: [{ familyName: "Alex" }] });
			expect(await google("send-again", id)).toEqual([
				reset
					? "The sync record was cleared. The next send will create a new Google contact. The old contact and its details stay in Google until you delete it there."
					: "Sending resumed. The next send will compare changes with the existing Google contact.",
			]);
			await counts(0, 0);
			const event = await ctx.db
				.selectFrom("change_log")
				.select("after_json")
				.where("action", "=", "google_send_again")
				.where("entity_id", "=", id)
				.executeTakeFirstOrThrow();
			expect(event.after_json).toBe(JSON.stringify({ outcome: reset ? "new" : "resume" }));
		} finally {
			await mcp.close();
			await server.close();
		}
	},
);

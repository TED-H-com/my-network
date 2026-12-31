import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { SelectQueryNode, sql } from "kysely";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { relationship, wangFirstCard } from "../../../test/helpers/drafts.ts";
import { signedInApp } from "../../../test/helpers/http.ts";
import { renderTestCard } from "../../../test/helpers/images.ts";
import { insertLegacyTag } from "../../../test/helpers/legacy-tags.ts";
import {
	contact,
	everyWord,
	identity,
	ouyang,
	person,
	personWithTags,
	wangDaming,
} from "../../../test/helpers/people.ts";
import {
	createTestRuntime,
	duringRead,
	TEST_DIALECT,
	type TestRuntime,
} from "../../../test/helpers/runtime.ts";
import { withSqliteWriter } from "../../../test/helpers/sqlite.ts";
import { Hold, readsTable } from "../../../test/helpers/staging.ts";
import { MOCK_API_KEY } from "../../../tools/mock-upstream/server.ts";
import { useMockUpstream } from "../../../tools/mock-upstream/testkit.ts";
import { peopleQuerySchema } from "../../shared/api.ts";
import { googleBusyMessage } from "../../shared/google.ts";
import { newId } from "../../shared/ids.ts";
import type { PersonDetail } from "../../shared/model.ts";
import { reviewSubject } from "../../shared/review.ts";
import type { AppContext } from "../context.ts";
import * as transactions from "../db/util.ts";
import { getAiUsage } from "../domain/ai-usage.ts";
import * as cards from "../domain/cards.ts";
import { createCard } from "../domain/cards.ts";
import { confirmCard } from "../domain/confirm.ts";
import { deletePerson } from "../domain/lifecycle.ts";
import { mergePeople } from "../domain/merge.ts";
import { getPerson, listPeople, markContacted, savePerson } from "../domain/people.ts";
import * as reads from "../domain/people-read.ts";
import { openReviewItem } from "../domain/review.ts";
import { writeSetting } from "../domain/settings.ts";
import { googleWorker } from "../google/jobs.ts";
import { exclusiveGoogle } from "../google/lease.ts";
import { enqueueJob } from "../jobs/queue.ts";
import { encryptSecret } from "../secrets.ts";
import { createMcpServer } from "./server.ts";

const tag = { name: "Friends", category: "custom" };
const create = {
	name: { local: "王大明", latin: "David Wang" },
	roles: [
		{
			organization: { local: "範例科技股份有限公司" },
			department: { latin: "Sales" },
			titles: [{ local: "經理", latin: "Manager" }],
		},
	],
	contacts: [{ kind: "email", value: "David.Wang@example.com", label: "Work" }],
	note: "At the fair",
	tags: [tag],
};

function writes(personId: string) {
	const bulk = { personIds: [personId], tags: [tag] };
	return {
		ask_contacts: { question: "誰在協會？" },
		log_contact: { personId },
		merge_roles: { personId, keptId: newId(), mergedId: newId(), baseUpdatedAt: "then" },
		undo_merge_roles: { personId, mergedId: newId(), baseUpdatedAt: "then" },
		set_followup: { personId, date: "2027-01-01", note: "Call" },
		append_note: { personId, text: "Lunch" },
		add_tags: bulk,
		remove_tags: bulk,
		create_contact: create,
	};
}

async function call(
	client: Client,
	name: string,
	args: Record<string, unknown> = {},
	error = false,
) {
	const result = CallToolResultSchema.parse(await client.callTool({ name, arguments: args }));
	expect(result.isError ?? false, JSON.stringify(result.content)).toBe(error);
	const [item] = result.content;
	if (result.content.length !== 1 || item?.type !== "text")
		throw new Error("Expected a single text result");
	return item.text;
}

async function read(
	client: Client,
	name: string,
	args: Record<string, unknown> = {},
): Promise<unknown> {
	return JSON.parse(await call(client, name, args));
}

describe("address book MCP tools", () => {
	const mock = useMockUpstream();
	let runtime: TestRuntime;
	let ctx: AppContext;
	let wang: PersonDetail;
	let clock: number;
	const clients: Client[] = [];

	async function connect(scope: "read" | "write" = "read", context = ctx) {
		const [local, remote] = InMemoryTransport.createLinkedPair();
		const server = createMcpServer(context, { scope, actor: "token:assistant" });
		const client = new Client({ name: "test", version: "1" });
		clients.push(client);
		await server.connect(remote);
		await client.connect(local);
		return client;
	}
	beforeEach(async () => {
		clock = Date.parse("2026-12-26T17:00:00.000Z");
		runtime = await createTestRuntime(
			{
				MYNETWORK_TIME_ZONE: "Asia/Taipei",
				MYNETWORK_AI_PROVIDER: "openai-compatible",
				MYNETWORK_AI_MODEL: "mock-gpt-small",
				MYNETWORK_AI_API_KEY: MOCK_API_KEY,
				MYNETWORK_AI_BASE_URL: mock().url,
			},
			{ now: () => new Date(clock) },
		);
		ctx = runtime.ctx;
		const edit = wangDaming();
		edit.note = "Met in Taipei";
		edit.nextFollowupDate = "2026-12-27";
		edit.nextFollowupNote = "Ask about the fair";
		wang = await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
		clock += 1000;
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		for (const client of clients.splice(0)) await client.close();
		await runtime.dispose();
	});

	it.skipIf(TEST_DIALECT !== "sqlite")(
		"reports busy when another writer blocks log_contact",
		async () => {
			const client = await connect("write");
			await sql`pragma busy_timeout = 50`.execute(ctx.db);
			using log = vi.spyOn(ctx.log, "error");
			await withSqliteWriter(ctx.databaseLocation, async () => {
				const text = await call(client, "log_contact", { personId: wang.id }, true);
				expect(JSON.parse(text)).toEqual({
					error: {
						code: "busy",
						message:
							"Another My Network process is writing to the database. Try again in a moment.",
						details: { retryAfterSeconds: 3 },
					},
				});
				expect(log).not.toHaveBeenCalled();
			});
		},
	);

	it("requires the thirteenth word in search_contacts", async () => {
		const add = (local: string) =>
			savePerson(ctx, null, { edit: person({ local }), baseUpdatedAt: null }, "owner");
		const wanted = await add(everyWord.query);
		await add(everyWord.other);
		expect(
			await read(await connect(), "search_contacts", { query: everyWord.query }),
		).toMatchObject({
			total: 1,
			items: [{ id: wanted.id }],
		});
	});

	it.each(["search_contacts", "get_contact", "get_organization", "get_dashboard"])(
		"%s keeps related rows when a contact is deleted during the read",
		async (tool) => {
			const args =
				tool === "get_organization"
					? { id: wang.identities[0]?.organization?.id }
					: tool === "get_contact"
						? { id: wang.id }
						: {};
			const expected = await read(await connect(), tool, args);
			// Hold the roles before the titles and tags are read.
			const result = await duringRead(
				runtime,
				new Hold(readsTable("identity")),
				async (reader) => read(await connect("read", reader.ctx), tool, args),
				() => deletePerson(ctx, wang.id, { deleteCards: false }, "owner"),
			);
			expect(result).toEqual(expected);
		},
	);

	it("create_contact never matches two contacts that never shared an email", async () => {
		const { ctx } = runtime;
		const before = "ana@example.org";
		let photos = 0;
		const result = await duringRead(
			runtime,
			new Hold((node) => readsTable("person_photo")(node) && ++photos === 2),
			async (reader) =>
				read(await connect("write", reader.ctx), "create_contact", {
					name: { latin: "Ana" },
					contacts: [{ kind: "email", value: before }],
				}),
			async () => {
				const row = await ctx.db
					.selectFrom("person")
					.selectAll()
					.where("id", "!=", wang.id)
					.executeTakeFirstOrThrow();
				const after = person({ latin: "Ana" }, { contacts: [contact("email", "new@example.org")] });
				const updated = await savePerson(
					ctx,
					row.id,
					{ edit: after, baseUpdatedAt: row.updated_at },
					"owner",
				);
				expect(updated.contacts.map((c) => c.value)).toEqual(["new@example.org"]);
				const other = person({ latin: "Ben" }, { contacts: [contact("email", before)] });
				await savePerson(ctx, null, { edit: other, baseUpdatedAt: null }, "owner");
			},
		);
		expect(result).toMatchObject({ name: { latin: "Ana" }, possibleDuplicates: [] });
	});

	it.each(["deleted", "merged", "edited"])(
		"reports a committed creation when the contact is %s before the first read",
		async (change) => {
			const client = await connect("write");
			const snapshot = transactions.readTransaction;
			let id = "";
			// Run the competing write after commit, immediately before the real read starts.
			using staged = vi.spyOn(transactions, "readTransaction");
			staged.mockImplementationOnce(async (db, work) => {
				const row = await ctx.db
					.selectFrom("person")
					.select(["id", "updated_at"])
					.where("id", "!=", wang.id)
					.executeTakeFirstOrThrow();
				id = row.id;
				if (change === "deleted") await deletePerson(ctx, id, { deleteCards: false }, "owner");
				else if (change === "merged") await mergePeople(ctx, wang.id, id, "owner");
				else
					await savePerson(
						ctx,
						id,
						{ edit: person({ latin: "Ana" }), baseUpdatedAt: row.updated_at },
						"owner",
					);
				return snapshot(db, work);
			});
			const result = await read(client, "create_contact", create);
			if (change === "edited")
				expect(result).toEqual({ id, name: { local: "", latin: "Ana" }, possibleDuplicates: [] });
			else
				expect(result).toEqual({
					id,
					created: true,
					present: false,
					message: "The contact was created and is no longer present. Do not create it again.",
					possibleDuplicates: [],
				});
		},
	);

	it("keeps duplicate names with the matching evidence when a match is deleted during creation", async () => {
		const result = await duringRead(
			runtime,
			new Hold(
				(node) => readsTable("contact_point")(node) && SelectQueryNode.is(node) && !!node.joins,
			),
			async (reader) => read(await connect("write", reader.ctx), "create_contact", create),
			() => deletePerson(ctx, wang.id, { deleteCards: false }, "owner"),
		);
		expect(result).toMatchObject({
			possibleDuplicates: [
				{ personId: wang.id, name: wang.name, reasons: expect.arrayContaining(["email"]) },
			],
		});
	});

	it("exposes only read-only Google sync status", async () => {
		const client = await connect();
		expect(await read(client, "get_google_sync_status")).toMatchObject({
			connected: false,
			email: null,
			linkEmail: null,
			accountMismatch: false,
			active: false,
			options: { daily: false },
		});
	});

	it("shows only count and time for a pending Google import in MCP", async () => {
		const at = ctx.now().toISOString();
		await ctx.db
			.insertInto("google_import")
			.values({
				job_id: "preview",
				position: 1,
				created_at: at,
				email: "owner@example.test",
				resource_name: "people/private",
				etag: "original",
				contact_json: '{"note":"PrivatePreview"}',
				summary_json: "{}",
				saved_json: null,
			})
			.execute();
		const client = await connect();
		const statusForAccount = () => read(client, "get_google_sync_status");
		expect(await statusForAccount()).not.toHaveProperty("importPreview");
		const auth = {
			clientEncrypted: encryptSecret(ctx.masterKey, "test-client"),
			refreshEncrypted: encryptSecret(ctx.masterKey, "test-refresh"),
			reconnect: false,
		};
		await writeSetting(ctx.db, at, "googleAuth", { ...auth, email: "other@example.test" });
		expect(await statusForAccount()).not.toHaveProperty("importPreview");
		await writeSetting(ctx.db, at, "googleAuth", { ...auth, email: "owner@example.test" });
		const status = await statusForAccount();
		expect(status).toMatchObject({ importPreview: { count: 1, at } });
		expect(JSON.stringify(status)).not.toMatch(/PrivatePreview|people\/private/);
	});
	it("counts stopped Google contacts without exposing their links in MCP status", async () => {
		await ctx.db
			.insertInto("google_link")
			.values({
				person_id: wang.id,
				resource_name: "people/c1",
				deleted_in_google: 1,
				keep_after_merge: 0,
				etag: "v1",
				baseline_json: "{}",
				last_synced_at: ctx.now().toISOString(),
				last_error: "",
			})
			.execute();
		const status = await read(await connect(), "get_google_sync_status");
		expect(status).toMatchObject({ stopped: 1, conflicts: 0 });
		expect(status).not.toHaveProperty("stoppedContacts");
	});

	it("explains the Google lease in MCP send status", async () => {
		const at = ctx.now().toISOString();
		await ctx.db
			.insertInto("auth_secret")
			.values({ key: "google_busy", value_json: "review", updated_at: at })
			.execute();
		await enqueueJob(ctx.db, at, { kind: "google_send", payload: null, maxAttempts: 1 });
		await googleWorker(ctx).idle();
		expect(await read(await connect(), "get_google_sync_status")).toMatchObject({
			last: {
				error: "busy",
				reason: "google_busy",
				message: "Google Contacts sync is running. Try again when it finishes.",
			},
		});
	});

	it("lists deleted and merged Google contacts in dashboard and Google question counts", async () => {
		await openReviewItem(ctx.db, ctx.now().toISOString(), {
			personId: wang.id,
			kind: "google_deleted",
			subjectKey: reviewSubject.googleDeleted(wang.id),
			payload: { resourceName: "people/c1" },
		});
		await openReviewItem(ctx.db, ctx.now().toISOString(), {
			personId: wang.id,
			kind: "google_merged",
			subjectKey: reviewSubject.googleMerged("merged"),
			payload: {
				mergedId: "merged",
				mergedName: "David",
				resourceName: "people/c2",
				linkedResourceName: "people/c2",
				etag: "v2",
				hash: "question",
				deferred: false,
				google: { notes: "In Google" },
			},
		});
		const client = await connect();
		const dashboard = await read(client, "get_dashboard");
		expect(dashboard).toMatchObject({
			review: { total: 2, byKind: { google_deleted: 1, google_conflict: 0, google_merged: 1 } },
		});
		const status = await read(client, "get_google_sync_status");
		expect(status).toMatchObject({ conflicts: 2 });
		expect(JSON.stringify([dashboard, status])).not.toMatch(/people\/c[12]|In Google/);
	});

	it("returns the same monthly AI usage to a read client", async () => {
		const client = await connect();
		expect(await read(client, "get_ai_usage")).toEqual(await getAiUsage(ctx));
		expect(await read(client, "get_ai_usage", { month: "2026-03" })).toEqual(
			await getAiUsage(ctx, "2026-03"),
		);
	});

	it.each(["read", "write"] as const)(
		"lists the same restricted set of tools for %s",
		async (scope) => {
			const client = await connect(scope);
			const { tools } = await client.listTools();
			expect(tools.map((t) => t.name).sort()).toEqual(
				[
					"search_contacts",
					"search_cards",
					"get_contact",
					"list_organizations",
					"get_organization",
					"list_tags",
					"get_dashboard",
					"get_google_sync_status",
					"get_ai_usage",
					...Object.keys(writes(wang.id)),
				].sort(),
			);
			for (const tool of tools) {
				expect(tool.description).toContain("Chinese and Latin");
				expect(tool.description).toContain("Do not translate");
				if (tool.name in writes(wang.id))
					expect(tool.description).toContain("Requires write scope");
			}
			const ask = tools.find((t) => t.name === "ask_contacts")?.description;
			for (const disclosure of [
				"bills",
				"question",
				"up to 200 tag names",
				"reply language",
				"today’s date",
				"current and previous week, month and year",
				"without contact records",
				"search_contacts",
			])
				expect(ask).toContain(disclosure);
		},
	);

	it("refuses every write and billed tool before it touches the database or provider", async () => {
		const client = await connect();
		const publish = vi.spyOn(ctx.events, "publish");
		for (const [name, args] of Object.entries(writes(wang.id))) {
			expect(await call(client, name, args, true)).toContain("can only read");
		}
		expect(publish).not.toHaveBeenCalled();
		expect(mock().control.requests).toHaveLength(0);
		expect(await getPerson(ctx.db, wang.id)).toEqual(wang);
		expect(
			await ctx.db
				.selectFrom("change_log")
				.select("id")
				.where("actor", "=", "token:assistant")
				.execute(),
		).toHaveLength(0);
	});

	it("merges roles from get_contact and undoes them with write scope", async () => {
		const client = await connect("write");
		const personId = wang.id;
		const keptId = wang.identities[0]?.id;
		const mergedId = wang.identities[1]?.id;
		expect(await read(client, "get_contact", { id: personId })).toMatchObject({
			updatedAt: wang.updatedAt,
			roles: [{ id: keptId }, { id: mergedId }],
		});
		const args = { personId, keptId, mergedId, baseUpdatedAt: wang.updatedAt };
		const result = z
			.object({ mergeId: z.string(), updatedAt: z.string(), organizationsDiffer: z.literal(true) })
			.parse(await read(client, "merge_roles", args));
		expect(await call(client, "merge_roles", args, true)).toContain("conflict");
		expect((await getPerson(ctx.db, personId)).identities).toHaveLength(1);
		expect(
			await call(
				client,
				"undo_merge_roles",
				{
					personId,
					mergedId,
					baseUpdatedAt: result.updatedAt,
					mergeId: newId(),
				},
				true,
			),
		).toContain("conflict");
		await exclusiveGoogle(ctx, async () => {
			const text = await call(
				client,
				"undo_merge_roles",
				{ personId, mergedId, baseUpdatedAt: result.updatedAt, mergeId: result.mergeId },
				true,
			);
			expect(JSON.parse(text)).toEqual({
				error: { code: "busy", message: googleBusyMessage, details: { reason: "google_busy" } },
			});
		});
		expect(
			await read(client, "undo_merge_roles", {
				personId,
				mergedId,
				baseUpdatedAt: result.updatedAt,
				mergeId: result.mergeId,
			}),
		).toMatchObject({ keptId, mergedId });
		expect((await getPerson(ctx.db, personId)).identities).toEqual(wang.identities);
	});

	it("starts each search at the first contact even when its filters name a group to start from", async () => {
		const client = await connect();
		const other = await savePerson(ctx, null, { edit: ouyang(), baseUpdatedAt: null }, "owner");
		// The web list can start at a name group; the tool pages with its own cursor instead.
		const from = peopleQuerySchema.parse({ from: "s15" });
		expect((await listPeople(ctx, from)).items.map((item) => item.id)).toEqual([other.id]);
		expect(await read(client, "search_contacts", { filters: { from: "s15" } })).toMatchObject({
			items: [{ id: wang.id }, { id: other.id }],
			nextCursor: null,
			total: 2,
		});
	});

	it("searches by keyword, tag and organisation ids, sort and due date, and pages the results", async () => {
		const client = await connect();
		const other = await savePerson(ctx, null, { edit: ouyang(), baseUpdatedAt: null }, "owner");
		const organization = wang.identities[0]?.organization;
		const tag = wang.tags.find((t) => t.name === "客戶");
		expect(organization).toBeTruthy();
		expect(tag).toBeTruthy();
		const search = await read(client, "search_contacts", {
			query: "台北 Chairman 半导体",
			organization: organization?.id,
			tags: [tag?.id],
			followup: "due",
		});
		expect(search).toMatchObject({
			items: [
				{
					id: wang.id,
					name: wang.name,
					headline: {
						organization: organization?.name,
						title: { local: "董事長", latin: "Chairman" },
					},
					tags: expect.arrayContaining([expect.objectContaining({ name: "客戶" })]),
					lastContactedDate: null,
					nextFollowupDate: "2026-12-27",
				},
			],
			total: 1,
			nextCursor: null,
		});
		expect(JSON.stringify(search)).not.toMatch(/Sha|@example|Met in Taipei/);
		const filters = { sort: "followup", followup: "scheduled", limit: 1 };
		expect(await read(client, "search_contacts", filters)).toMatchObject({
			items: [{ id: wang.id }],
			nextCursor: "1",
			total: 2,
		});
		expect(await read(client, "search_contacts", { ...filters, cursor: "1" })).toMatchObject({
			items: [{ id: other.id }],
			nextCursor: null,
		});
		expect(await read(client, "search_contacts", { tags: [newId()] })).toMatchObject({ total: 0 });
		expect(await read(client, "search_contacts", { organization: newId() })).toMatchObject({
			total: 0,
		});
	});

	it("returns labelled details and both scripts, including past roles, without image or source fields", async () => {
		const client = await connect();
		const edit = wangDaming();
		edit.identities.push(
			identity({ latin: "Museum" }, [], {
				isCurrent: false,
				startDate: "2010-01-01",
				endDate: "2012-06-30",
				titles: [{ id: null, title: { local: "館長", latin: "Director" }, isCurrent: false }],
			}),
		);
		const { id } = await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
		const detail = await read(client, "get_contact", { id });
		expect(detail).toMatchObject({
			name: wang.name,
			contacts: [{ kind: "mobile", value: "0912-345-678" }],
			roles: [
				{
					department: { local: "董事長室" },
					contacts: expect.arrayContaining([
						expect.objectContaining({ label: "TEL", kind: "phone" }),
						expect.objectContaining({
							kind: "address",
							value: expect.stringContaining("台北"),
							valueLatin: expect.stringContaining("Taipei"),
						}),
					]),
				},
				{ organization: { name: { local: "台灣範例產業協會" } } },
				{
					isCurrent: false,
					startDate: "2010-01-01",
					endDate: "2012-06-30",
					titles: [{ title: { local: "館長", latin: "Director" }, isCurrent: false }],
				},
			],
		});
		expect(JSON.stringify(detail)).not.toMatch(
			/Sha|photos|avatar|sourceCard|normalized|cardIds|identityId|faces/,
		);
		const roleId = wang.identities[0]?.id;
		expect(await read(client, "get_contact", { id: wang.id, limit: 1 })).toMatchObject({
			roles: [{ id: roleId, nextCursor: "1" }],
			nextCursor: "1",
		});
		expect(
			await read(client, "get_contact", { id: wang.id, roleId, limit: 1, cursor: "1" }),
		).toMatchObject({
			role: {
				titles: [{ title: { latin: "CEO" } }],
				contacts: [{ kind: "email" }],
				nextCursor: "2",
			},
		});
		expect(await read(client, "get_contact", { id: wang.id, limit: 1, cursor: "1" })).toMatchObject(
			{ roles: [{ id: wang.identities[1]?.id }], nextCursor: null },
		);
		expect(await call(client, "get_contact", { id: wang.id, roleId: newId() }, true)).toContain(
			"not_found",
		);
	});

	it("gives the relationship facts for a real card without its image or id", async () => {
		const client = await connect();
		const card = await createCard(ctx, { front: await renderTestCard() });
		const facts = relationship({
			receivedDate: "2026-06-03",
			occasion: "Computex",
			introducerText: "May Lin",
			note: "Morning",
		});
		const saved = await confirmCard(
			ctx,
			card.id,
			{
				draft: wangFirstCard(),
				personId: null,
				baseUpdatedAt: null,
				isSelf: false,
				relationship: facts,
				faceIds: [],
			},
			"owner",
		);
		const detail = await read(client, "get_contact", { id: saved.personId });
		expect(detail).toMatchObject({ cards: [facts] });
		expect(JSON.stringify(detail)).not.toContain(card.id);
		expect(JSON.stringify(detail)).not.toMatch(/images|Sha|[0-9a-f]{64}/);
	});

	it("lists organisations and tags with counts, then reads a member's role", async () => {
		const client = await connect();
		const org = wang.identities[0]?.organization;
		expect(
			await read(client, "list_organizations", { query: "范例科技", kind: "company" }),
		).toMatchObject({ total: 1, items: [{ id: org?.id, name: org?.name, personCount: 1 }] });
		expect(await read(client, "list_organizations", { limit: 1 })).toMatchObject({
			total: 2,
			nextCursor: "1",
		});
		expect(await read(client, "get_organization", { id: org?.id })).toMatchObject({
			name: org?.name,
			members: [
				{
					person: { id: wang.id, name: wang.name },
					roleId: wang.identities[0]?.id,
					titles: [{ title: { latin: "Chairman" } }, { title: { latin: "CEO" } }],
				},
			],
		});
		expect(await read(client, "list_tags")).toMatchObject({
			items: expect.arrayContaining([
				expect.objectContaining({ name: "半導體", personCount: 1, category: "industry" }),
			]),
		});
		expect(await read(client, "list_tags", { limit: 1, cursor: "1" })).toMatchObject({
			nextCursor: null,
			total: 2,
		});
	});

	it("shows today's dashboard with due and upcoming notes and no drafts, settings or images", async () => {
		const edit = person(
			{ latin: "May" },
			{ nextFollowupDate: "2027-01-02", nextFollowupNote: "Email" },
		);
		await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
		const dashboard = await read(await connect(), "get_dashboard");
		expect(dashboard).toMatchObject({
			today: "2026-12-27",
			counts: { people: 2, organizations: 2 },
			review: { total: 0, byKind: { google_conflict: 0, google_deleted: 0 } },
			followups: {
				due: [{ person: { id: wang.id }, note: wang.nextFollowupNote }],
				upcoming: [{ person: { name: { latin: "May" } }, note: "Email" }],
			},
			recentPeople: expect.arrayContaining([expect.objectContaining({ id: wang.id })]),
		});
		expect(JSON.stringify(dashboard)).not.toMatch(/drafts|aiConfigured|Sha/);
	});

	it("bounds results and returns tool errors for invalid input without breaking the connection", async () => {
		const client = await connect("write");
		expect(await call(client, "get_contact", { id: "bad" }, true)).toContain("UUIDv7");
		expect(await call(client, "get_contact", { id: newId() }, true)).toContain("not_found");
		expect(
			await call(client, "log_contact", { personId: wang.id, date: "2026-02-30" }, true),
		).toContain("YYYY-MM-DD");
		expect(await call(client, "search_contacts", { limit: 51 }, true)).toContain("limit");
		expect(
			await call(
				client,
				"create_contact",
				{ name: { local: " " }, contacts: create.contacts },
				true,
			),
		).toContain("name");
		for (let i = 0; i < 20; i++) {
			await savePerson(
				ctx,
				null,
				{ edit: person({ latin: `May ${i}` }), baseUpdatedAt: null },
				"owner",
			);
		}
		expect(await read(client, "search_contacts")).toMatchObject({
			items: expect.any(Array),
			nextCursor: "20",
			total: 21,
		});
	});

	it("interprets a billed question with the configured provider and returns filters and matches", async () => {
		mock().control.enqueue({
			value: {
				isSearch: true,
				understood: "在協會的人",
				keywords: [],
				tags: [],
				organizationKinds: ["association"],
				receivedFrom: "",
				receivedTo: "",
				contactedFrom: "",
				contactedTo: "",
				notContactedSince: "",
				followup: "any",
				face: "any",
				sort: "name",
			},
		});
		const other = await savePerson(
			ctx,
			null,
			{
				edit: person(
					{ local: "林小美" },
					{ identities: [identity({ local: "台灣範例產業協會" }, [])] },
				),
				baseUpdatedAt: null,
			},
			"owner",
		);
		await savePerson(ctx, null, { edit: ouyang(), baseUpdatedAt: null }, "owner");
		const client = await connect("write");
		const answer = await read(client, "ask_contacts", {
			...writes(wang.id).ask_contacts,
			limit: 1,
		});
		expect(answer).toMatchObject({
			understood: "在協會的人",
			fallback: false,
			query: { orgKinds: ["association"] },
			people: { nextCursor: "1", total: 2 },
		});
		const page = z.object({
			items: z.array(z.object({ id: z.string() })).length(1),
			nextCursor: z.string().nullable(),
		});
		const { query, people } = z.object({ query: z.unknown(), people: page }).parse(answer);
		const next = page.parse(
			await read(client, "search_contacts", { filters: query, cursor: people.nextCursor }),
		);
		expect(next.nextCursor).toBeNull();
		expect([...people.items, ...next.items].map((item) => item.id).sort()).toEqual(
			[wang.id, other.id].sort(),
		);
		expect(JSON.stringify(answer)).not.toContain(MOCK_API_KEY);
		expect(mock().control.requests).toHaveLength(1);
	});

	it.each(["log_contact", "set_followup", "append_note", "create_contact"] as const)(
		"publishes one person event for the record saved by %s",
		async (tool) => {
			const client = await connect("write");
			const publish = vi.spyOn(ctx.events, "publish");
			const { id } = z
				.object({ id: z.string() })
				.parse(await read(client, tool, writes(wang.id)[tool]));
			expect(publish.mock.calls).toEqual([[{ type: "person", personId: id }]]);
		},
	);

	it.each(["!!!", "🌈"])("rejects the tag %s in create_contact input", async (name) => {
		const client = await connect("write");
		const args = { ...create, tags: [tag, { ...tag, name }] };
		const failure = await call(client, "create_contact", args, true);
		expect(failure).toContain("A tag needs a name");
		expect(failure).toContain("tags");
		expect(await ctx.db.selectFrom("person").select("id").execute()).toEqual([{ id: wang.id }]);
	});

	it("keeps an omitted follow-up note and accepts a replacement or an explicit clear", async () => {
		const client = await connect("write");
		const date = "2027-02-01";
		for (const [input, expected] of [
			[{}, wang.nextFollowupNote],
			[{ note: "Call after lunch" }, "Call after lunch"],
			[{ note: "" }, ""],
		] as const) {
			const saved = await read(client, "set_followup", { personId: wang.id, date, ...input });
			const fields = { nextFollowupDate: date, nextFollowupNote: expected };
			expect(saved).toMatchObject(fields);
			expect(await getPerson(ctx.db, wang.id)).toMatchObject(fields);
		}
	});

	it("logs contact, sets and clears follow-up and appends a local dated paragraph without changing other data", async () => {
		const client = await connect("write");
		const args = writes(wang.id);
		expect(await read(client, "log_contact", args.log_contact)).toEqual({
			id: wang.id,
			lastContactedDate: "2026-12-27",
		});
		expect(await read(client, "set_followup", args.set_followup)).toMatchObject({
			nextFollowupDate: "2027-01-01",
			nextFollowupNote: "Call",
		});
		await read(client, "append_note", args.append_note);
		await read(client, "set_followup", { personId: wang.id, date: null, note: "" });
		const updated = await getPerson(ctx.db, wang.id);
		expect(updated).toMatchObject({
			note: "Met in Taipei\n\n[2026-12-27] Lunch",
			lastContactedDate: "2026-12-27",
			nextFollowupDate: null,
			nextFollowupNote: "",
			identities: wang.identities,
			contacts: wang.contacts,
			tags: wang.tags,
		});
		const log = await ctx.db
			.selectFrom("change_log")
			.select("action")
			.where("actor", "=", "token:assistant")
			.orderBy("id")
			.execute();
		expect(log.map((r) => r.action)).toEqual(["contacted", "update", "update", "update"]);
	});

	it("surfaces an intervening real edit as a conflict without retrying", async () => {
		const client = await connect("write");
		const snapshot = reads.snapshotPersonEdit;
		vi.spyOn(reads, "snapshotPersonEdit").mockImplementationOnce(async (db, id) => {
			const stale = await snapshot(db, id);
			await markContacted(ctx, id, "2026-12-24", "owner");
			return stale;
		});
		const failure = await call(client, "set_followup", writes(wang.id).set_followup, true);
		expect(JSON.parse(failure)).toMatchObject({ error: { code: "conflict" } });
		expect(await getPerson(ctx.db, wang.id)).toMatchObject({
			lastContactedDate: "2026-12-24",
			nextFollowupDate: wang.nextFollowupDate,
			nextFollowupNote: wang.nextFollowupNote,
		});
	});

	it("adds and removes several tags for multiple people and logs each change", async () => {
		const client = await connect("write");
		const other = await savePerson(ctx, null, { edit: ouyang(), baseUpdatedAt: null }, "owner");
		const publish = vi.spyOn(ctx.events, "publish");
		const args = {
			personIds: [other.id, wang.id],
			tags: [tag, { name: "Taipei", category: "region" }],
		};
		for (const action of ["add", "remove"]) {
			publish.mockClear();
			const result = await read(client, `${action}_tags`, args);
			expect(publish.mock.calls).toEqual(
				args.personIds.map((personId) => [{ type: "person", personId }]),
			);
			expect(result).toEqual({
				results: args.tags.map((tag) => ({ tag, changed: args.personIds })),
			});
			for (const id of args.personIds) {
				const tags = (await getPerson(ctx.db, id)).tags.map((t) => t.name);
				expect(tags.includes("Friends")).toBe(action === "add");
				expect(tags).toContain("客戶");
			}
		}
		const log = await ctx.db
			.selectFrom("change_log")
			.select("action")
			.where("actor", "=", "token:assistant")
			.execute();
		expect(log.filter((r) => r.action === "tag_added")).toHaveLength(4);
		expect(log.filter((r) => r.action === "tag_removed")).toHaveLength(4);
	});

	it("edits notes and removes links above the tag limit while refusing a new link", async () => {
		const client = await connect("write");
		const edit = personWithTags("Ana", 200);
		const { id } = await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
		await insertLegacyTag(ctx.db, id);
		const original = await getPerson(ctx.db, id);
		await read(client, "append_note", { personId: id, text: "Lunch" });
		const edited = await getPerson(ctx.db, id);
		expect(edited.note).toContain("Lunch");
		expect(edited.tags).toEqual(original.tags);
		const failure = await call(client, "add_tags", { personIds: [id], tags: [tag] }, true);
		expect(JSON.parse(failure)).toMatchObject({ error: { details: { reason: "tag_limit" } } });
		const args = { personIds: [id], tags: [{ name: "Group 201", category: "custom" }] };
		await read(client, "add_tags", args);
		await read(client, "remove_tags", args);
		expect((await getPerson(ctx.db, id)).tags).toHaveLength(200);
	});

	it("returns tag_limit and rolls back the entire add_tags batch", async () => {
		const client = await connect("write");
		const edit = personWithTags("Ana", 199);
		const saved = await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
		const publish = vi.spyOn(ctx.events, "publish");
		const args = {
			personIds: [wang.id, saved.id],
			tags: [tag, { name: "Taipei", category: "region" }],
		};
		const failure = await call(client, "add_tags", args, true);
		expect(JSON.parse(failure)).toMatchObject({
			error: { code: "conflict", details: { reason: "tag_limit", limit: 200, atLimit: 1 } },
		});
		expect(publish).not.toHaveBeenCalled();
		expect(await getPerson(ctx.db, saved.id)).toEqual(saved);
		expect(await getPerson(ctx.db, wang.id)).toEqual(wang);
		expect(
			await ctx.db
				.selectFrom("tag")
				.select("name")
				.where(
					"name",
					"in",
					args.tags.map((t) => t.name),
				)
				.execute(),
		).toEqual([]);
		expect(
			await ctx.db
				.selectFrom("change_log")
				.select("id")
				.where("actor", "=", "token:assistant")
				.execute(),
		).toEqual([]);
	});

	it("rolls back earlier tags when a later name fails domain validation", async () => {
		const client = await connect("write");
		const publish = vi.spyOn(ctx.events, "publish");
		const args = writes(wang.id).add_tags;
		const invalid = { ...args, tags: [tag, { ...tag, name: "!!!" }] };
		expect(await call(client, "add_tags", invalid, true)).toContain("bad_request");
		expect(publish).not.toHaveBeenCalled();
		expect(await getPerson(ctx.db, wang.id)).toEqual(wang);
		for (const tool of ["add_tags", "remove_tags"]) {
			publish.mockClear();
			expect(await read(client, tool, args)).toEqual({ results: [{ tag, changed: [wang.id] }] });
			expect(publish.mock.calls).toEqual([[{ type: "person", personId: wang.id }]]);
			publish.mockClear();
			await read(client, tool, args);
			expect(publish).not.toHaveBeenCalled();
		}
	});

	it("search_cards trims before the 200 character limit and rejects invalid pages without side effects", async () => {
		const client = await connect();
		const publish = vi.spyOn(ctx.events, "publish");
		const list = vi.spyOn(cards, "listCards");
		const query = "界".repeat(200);
		expect(await read(client, "search_cards", { query: ` ${query} `, limit: 50 })).toEqual({
			items: [],
			nextCursor: null,
		});
		expect(list).toHaveBeenCalledWith(ctx.db, expect.objectContaining({ q: query, limit: 50 }));
		list.mockClear();
		expect(await call(client, "search_cards", { query: `${query}界` }, true)).toContain("200");
		for (const args of [
			{ limit: 0 },
			{ limit: 51 },
			{ cursor: "1" },
			{ status: "unknown" },
			{ contact: "" },
			{ extra: true },
		]) {
			expect(await call(client, "search_cards", args, true)).toContain(Object.keys(args)[0]);
		}
		expect(publish).not.toHaveBeenCalled();
		expect(mock().control.requests).toHaveLength(0);
		expect(list).not.toHaveBeenCalled();
	});

	it("search_cards defaults to 20 active cards and returns only the wall fields", async () => {
		const client = await connect();
		const list = cards.listCards;
		using lookup = vi.spyOn(cards, "listCards").mockImplementation(async (db, query) => ({
			...(await list(db, query)),
			internal: "private data",
		}));
		expect(await read(client, "search_cards")).toEqual({ items: [], nextCursor: null });
		expect(lookup).toHaveBeenCalledWith(
			ctx.db,
			expect.objectContaining({ status: "active", limit: 20 }),
		);
	});

	it("round-trips explicit name parts and exports only matching pairs", async () => {
		const client = await connect("write");
		const http = await signedInApp(runtime);
		const save = async (input: Record<string, unknown>) => {
			const { id } = z
				.object({ id: z.string() })
				.parse(await read(client, "create_contact", input));
			return { id, detail: await read(client, "get_contact", { id }) };
		};
		const name = { local: "歐陽雲朵", latin: "Kit Cloud" };
		const familyName = { local: "歐陽", latin: "Cloud" };
		const givenName = { local: "雲朵", latin: "Kit" };
		const both = await save({ name, familyName: { ...familyName, local: " 歐陽 " }, givenName });
		expect(both.detail).toMatchObject({ name, familyName, givenName });
		for (const [local, n] of [
			["歐陽雲朵", "歐陽;雲朵;;;"],
			["歐陽星星", "歐陽星星;;;;"],
		] as const) {
			const parts = {
				name: { local },
				familyName: { local: "歐陽" },
				givenName: { local: "雲朵" },
			};
			const { id, detail } = await save(parts);
			expect(detail).toMatchObject(parts);
			const vcard = await http.request(`/api/people/${id}/contact.vcf`);
			expect(await vcard.text()).toContain(`\r\nN:${n}\r\n`);
		}
		const empty = { local: "", latin: "" };
		expect((await save({ name })).detail).toMatchObject({
			name,
			familyName: empty,
			givenName: empty,
		});
	});

	it("bounds each explicit name part at 500 characters without saving invalid contacts", async () => {
		const client = await connect("write");
		const name = { latin: "Kit Cloud" };
		const full = { local: "界".repeat(500), latin: "X".repeat(500) };
		for (const field of ["familyName", "givenName"]) {
			const created = await read(client, "create_contact", { name, [field]: full });
			const { id } = z.object({ id: z.string() }).parse(created);
			expect(await read(client, "get_contact", { id })).toMatchObject({ [field]: full });
			for (const script of ["local", "latin"]) {
				const args = { name, [field]: { [script]: "X".repeat(501) } };
				const failure = await call(client, "create_contact", args, true);
				expect(failure).toContain("Input validation error");
				expect(failure).toContain("500");
			}
		}
		expect(await ctx.db.selectFrom("person").select("id").execute()).toHaveLength(3);
	});

	it("creates a separate person and reports existing matches without merging", async () => {
		const client = await connect("write");
		const created = await read(client, "create_contact", create);
		expect(created).toMatchObject({
			name: wang.name,
			possibleDuplicates: [
				{ personId: wang.id, name: wang.name, reasons: expect.arrayContaining(["email"]) },
			],
		});
		const { id } = z.object({ id: z.string() }).parse(created);
		expect(id).not.toBe(wang.id);
		expect(await getPerson(ctx.db, id)).toMatchObject({
			name: wang.name,
			identities: [
				{
					organization: wang.identities[0]?.organization,
					department: { latin: "Sales" },
					titles: [{ title: { local: "經理", latin: "Manager" } }],
				},
			],
			contacts: create.contacts,
			note: create.note,
			tags: [tag],
		});
		expect(await getPerson(ctx.db, wang.id)).toEqual(wang);
		expect(
			await ctx.db
				.selectFrom("change_log")
				.select("actor")
				.where("entity_id", "=", id)
				.where("action", "=", "create")
				.execute(),
		).toEqual([{ actor: "token:assistant" }]);
		expect(await read(client, "create_contact", { name: { latin: "  June  " } })).toMatchObject({
			name: { local: "", latin: "June" },
			possibleDuplicates: [],
		});
	});

	it("does not truncate an existing note to make room for a paragraph", async () => {
		const edit = person(
			{ latin: "May" },
			{ note: "a".repeat(20000), contacts: [contact("email", "may@example.com")] },
		);
		const { id } = await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
		expect(
			await call(await connect("write"), "append_note", { personId: id, text: "more" }, true),
		).toContain("bad_request");
		expect((await getPerson(ctx.db, id)).note).toBe(edit.note);
	});
});

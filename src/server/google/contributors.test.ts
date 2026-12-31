import { createWriteStream } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { googleLeaseFixture } from "../../../test/helpers/google-lease.ts";
import { contact, person } from "../../../test/helpers/people.ts";
import { createTestRuntime } from "../../../test/helpers/runtime.ts";

import { reviewListSchema } from "../../shared/review-answer.ts";
import { restoreInstallationBackup, writeInstallationBackup } from "../domain/backup.ts";
import { mergePeople, undoMergePeople } from "../domain/merge.ts";
import { reviewPayload } from "../domain/review.ts";
import { readSetting } from "../domain/settings.ts";
import { bulkTag } from "../domain/tags.ts";
import { getJob } from "../jobs/queue.ts";
import { googleWorker, queueGoogleImport, queueSend } from "./jobs.ts";
import { answerGoogle } from "./sync.ts";

const { fixture, add, finish, send, receive, link, questions, takeOver, duringHold } =
	googleLeaseFixture();
const update = "/v1/people:batchUpdateContacts";
const create = "/v1/people:batchCreateContacts";
const merge = (keeper: string, source: string) =>
	mergePeople(fixture().ctx, keeper, source, "owner");
const undo = (source: string) => undoMergePeople(fixture().ctx, source, "owner");
const other = (note = "") => add(person({ latin: "Mei Chen" }, { note }));
const baseline = async (id: string) => JSON.parse((await link(id)).baseline_json);

async function expectLink(id: string, ...ids: string[]) {
	expect((await baseline(id)).contributors).toEqual(ids.sort());
}

async function heldSend(path: string, work: () => Promise<void>) {
	const { ctx, control } = fixture();
	const job = await queueSend(ctx);
	await ctx.db.updateTable("job").set({ max_attempts: 1 }).where("id", "=", job.id).execute();
	if (path === update) control.enqueue({});
	control.enqueue({}, {}, { hold: "request" });
	const sending = googleWorker(ctx).idle();
	try {
		await duringHold(path, work);
	} finally {
		await sending;
	}
	expect(control.requests.at(-1)?.responseStatus).toBe(200);
}

async function open(kind: "google_update" | "google_conflict" | "google_merged") {
	const row = (await questions()).find((q) => q.kind === kind && q.status === "open");
	expect.assert(row);
	return row;
}

async function ownerQuestion(id: string) {
	const response = await fixture().client.request("/api/review");
	expect(response.status).toBe(200);
	const body = await response.json();
	expect(JSON.stringify(body)).not.toMatch(/"contributors(Incomplete)?"/);
	const item = reviewListSchema.parse(body).items.find((item) => item.id === id);
	expect.assert(item);
	return item;
}

async function expectQuestion(kind: Parameters<typeof open>[0], ...ids: string[]) {
	const row = await open(kind);
	expect(JSON.parse(row.payload_json).contributors).toEqual(ids.sort());
	expect(JSON.parse(row.payload_json)).not.toHaveProperty("contributorsIncomplete");
	expect((await ownerQuestion(row.id)).kind).toBe(kind);
	return row;
}

it("creates separate, merged and nested links with every descendant exactly once", async () => {
	const single = await add();
	const pair = await add();
	const source = await other();
	await merge(pair, source);
	const leaf = await other();
	const parent = await add();
	const root = await add();
	await merge(parent, leaf);
	await merge(root, parent);
	expect(await send()).toMatchObject({ created: 3 });
	await expectLink(single, single);
	await expectLink(pair, pair, source);
	await expectLink(root, root, parent, leaf);
});

it("includes a new merge made while Google holds the create", async () => {
	const keeper = await add();
	const source = await other();
	await merge(keeper, source);
	const next = await heldMerge(keeper, create);
	await expectLink(keeper, keeper, source, next);
});

it("adds a new group member at confirmation of an in-flight update", async () => {
	const keeper = await add();
	await send();
	await fixture().ctx.db.updateTable("person").set({ note: "Call in July" }).execute();
	const next = await heldMerge(keeper, update);
	await expectLink(keeper, keeper, next);
});

async function heldMerge(keeper: string, path: string) {
	let next = "";
	await heldSend(path, async () => {
		next = await other();
		await merge(keeper, next);
	});
	return next;
}

it("keeps the dispatch group and adds the current group on a late create after undo", async () => {
	const keeper = await add();
	const source = await other("Call in June");
	await merge(keeper, source);
	let next = "";
	await heldSend(create, async () => {
		fixture().advance(46_000);
		await undo(source);
		next = await other();
		await merge(keeper, next);
	});
	await expectLink(keeper, keeper, source, next);
});

it.each(["note", "memberships"])(
	"stamps a merged %s update before dispatch and keeps both IDs after undo",
	async (field) => {
		const { ctx } = fixture();
		const keeper = await add();
		const tag = { name: "Research", category: "custom" } as const;
		if (field === "memberships") await bulkTag(ctx, [await add()], tag, "add", "owner");
		await send();
		const source = await other(field === "note" ? "Call in June" : "");
		if (field === "memberships") await bulkTag(ctx, [source], tag, "add", "owner");
		await merge(keeper, source);
		await expectLink(keeper, keeper);
		await heldSend(update, async () => {
			await expectLink(keeper, keeper, source);
			if (field === "memberships") expect(await baseline(keeper)).not.toHaveProperty("mergedSend");
		});
		await expectLink(keeper, keeper, source);
		await undo(source);
		await expectLink(keeper, keeper, source);
		await send();
		await expectLink(keeper, keeper, source);
	},
);

it("advances a matching Google copy without an update request", async () => {
	const { control } = fixture();
	const keeper = await add();
	await send();
	const source = await other("Call in June");
	await merge(keeper, source);
	control.google.edit((await link(keeper)).resource_name, {
		biographies: [{ value: "Call in June", contentType: "TEXT_PLAIN" }],
	});
	expect(await send()).toMatchObject({ updated: 1 });
	expect(control.requests.some((r) => r.path === update)).toBe(false);
	await expectLink(keeper, keeper, source);
});

async function mergeWithoutFieldChanges(keeper: string, ...past: string[]) {
	const before = await link(keeper);
	const source = await other();
	await merge(keeper, source);
	fixture().advance(5000);
	expect(await send()).toMatchObject({ unchanged: 1, updated: 0 });
	expect(fixture().control.requests.some((r) => r.path === update)).toBe(false);
	const after = await link(keeper);
	expect(after).toEqual({
		...before,
		baseline_json: JSON.stringify({
			...JSON.parse(before.baseline_json),
			contributors: [keeper, ...past, source].sort(),
		}),
	});
}

it("adds a merged name with no field changes without moving the agreement", async () => {
	const keeper = await add();
	await send();
	await mergeWithoutFieldChanges(keeper);
});

it("keeps a past contributor when another merge changes no Google fields", async () => {
	const { keeper, past } = await history();
	await expectLink(keeper, keeper, past);
	await mergeWithoutFieldChanges(keeper, past);
});

it("copies an inherited link unchanged and returns its enlarged list on undo", async () => {
	const source = await other();
	await send();
	const keeper = await add();
	const member = await other("Call in June");
	await merge(keeper, member);
	const { mergeId } = await merge(keeper, source);
	await expectLink(keeper, source);
	const row = await fixture()
		.ctx.db.selectFrom("change_log")
		.select("after_json")
		.where("entity_type", "=", "merge")
		.where("group_id", "=", mergeId)
		.executeTakeFirstOrThrow();
	const copy = JSON.parse(row.after_json ?? "{}").googleLinkBeforeMerge;
	expect(JSON.parse(copy.baseline_json).contributors).toEqual([source]);
	await send();
	await expectLink(keeper, keeper, source, member);
	await undo(source);
	await expectLink(source, keeper, source, member);
});

it("reopens a dismissed Google question on undo when a send has only stamped the inherited list", async () => {
	const { ctx, control } = fixture();
	const tag = { name: "Research", category: "custom" } as const;
	const source = await add();
	await bulkTag(ctx, [await other()], tag, "add", "owner");
	await send();
	control.google.edit((await link(source)).resource_name, { nicknames: [{ value: "Remote" }] });
	await receive();
	const original = await open("google_update");
	const keeper = await add();
	await bulkTag(ctx, [keeper], tag, "add", "owner");
	await merge(keeper, source);
	// Google reverted the nickname, so the tag can go out.
	control.google.edit((await link(keeper)).resource_name, { nicknames: [] });
	const inherited = await link(keeper);
	await heldSend(update, async () => {
		expect(await link(keeper)).toEqual({
			...inherited,
			baseline_json: JSON.stringify({
				...JSON.parse(inherited.baseline_json),
				contributors: [keeper, source].sort(),
			}),
		});
		expect((await questions()).map((q) => q.status)).toEqual(["dismissed"]);
		fixture().advance(46_000);
		await undo(source);
		await expectLink(source, keeper, source);
		// The answer hash follows the person's edit version, which undo advanced.
		const [reopened] = await questions();
		expect.assert(reopened);
		const { hash } = reviewPayload(reopened, "google_update");
		expect(reopened).toEqual({
			...original,
			payload_json: JSON.stringify({ ...JSON.parse(original.payload_json), hash }),
		});
	});
});

it.each([false, true])(
	"imports a Google contact with its local group (existing keeper %s)",
	async (existing) => {
		const { ctx, control } = fixture();
		const email = "david@example.test";
		const ids: string[] = [];
		if (existing) {
			const keeper = await add(
				person({ latin: "David Wang" }, { contacts: [contact("email", email)] }),
			);
			const source = await other();
			await merge(keeper, source);
			ids.push(keeper, source);
		}
		control.google.edit("people/david", {
			names: [{ givenName: "David", familyName: "Wang" }],
			emailAddresses: [{ value: email }],
		});
		const preview = await queueGoogleImport(ctx, null);
		await finish(preview);
		const keeper = ids[0];
		await finish(
			await queueGoogleImport(ctx, {
				previewId: preview.id,
				decisions: [
					keeper
						? { position: 1, action: "merge", personId: keeper }
						: { position: 1, action: "new" },
				],
			}),
		);
		const row = await ctx.db.selectFrom("google_link").selectAll().executeTakeFirstOrThrow();
		expect(row.resource_name).toBe("people/david");
		expect(JSON.parse(row.baseline_json)).not.toHaveProperty("contributorsIncomplete");
		await expectLink(row.person_id, ...(keeper ? ids : [row.person_id]));
	},
);

it.each([false, true])(
	"keeps all contributors on a late update (live owner changed %s)",
	async (moved) => {
		const keeper = await add();
		await send();
		const before = await link(keeper);
		const source = await other("Call in June");
		await merge(keeper, source);
		let owner = keeper;
		await heldSend(update, async () => {
			await takeOver();
			if (moved) {
				owner = await add();
				await merge(owner, keeper);
			}
		});
		expect((await link(owner)).etag).not.toBe(before.etag);
		await expectLink(owner, keeper, source, ...(moved ? [owner] : []));
	},
);

it("books no contact as failed when the lease is taken before a create is staged", async () => {
	const { ctx, control } = fixture();
	await add();
	const job = await queueSend(ctx);
	await ctx.db.updateTable("job").set({ max_attempts: 1 }).where("id", "=", job.id).execute();
	// The dispatch group is now read inside the writer. Hold the label
	// lookup immediately before staging, while no writer lock is held.
	control.enqueue({}, { hold: "request" });
	const sending = googleWorker(ctx).idle();
	await duringHold("/v1/contactGroups", takeOver);
	await sending;
	expect(control.requests.some((r) => r.path === create)).toBe(false);
	expect(await getJob(ctx.db, job.id)).toMatchObject({ status: "failed" });
	expect(await readSetting(ctx.db, "googleRun")).toMatchObject({
		pending: 0,
		last: { jobId: job.id, error: "busy", created: 0, failed: 0 },
	});
	expect(await ctx.db.selectFrom("google_link").select("person_id").execute()).toEqual([]);
});

it("reads a legacy link without a list and stamps its next ordinary write", async () => {
	const { ctx } = fixture();
	const id = await add();
	await send();
	const legacy = await baseline(id);
	delete legacy.contributors;
	await ctx.db
		.updateTable("google_link")
		.set({ baseline_json: JSON.stringify(legacy) })
		.execute();
	expect(await send()).toMatchObject({ unchanged: 1 });
	expect(await baseline(id)).toEqual(legacy);
	await ctx.db.updateTable("person").set({ note: "Call next week" }).execute();
	await heldSend(update, () => expectLink(id, id));
	await expectLink(id, id);
});

// Make a real historical contributor that is no longer in the keeper's group.
async function history() {
	const keeper = await add();
	const past = await other();
	await merge(keeper, past);
	await send();
	await undo(past);
	return { keeper, past, name: (await link(keeper)).resource_name };
}

it.each(["take_google", "keep_mine", "send_mine"] as const)(
	"retains past and newly merged people in the preview and link for %s",
	async (decision) => {
		const { ctx, control } = fixture();
		const { keeper, past, name } = await history();
		const outgoing = decision === "send_mine";
		if (outgoing)
			await ctx.db.updateTable("person").set({ note: "Local" }).where("id", "=", keeper).execute();
		control.google.edit(
			name,
			outgoing ? { biographies: [{ value: "Remote" }] } : { nicknames: [{ value: "Remote" }] },
		);
		if (outgoing) await send();
		else await receive();
		const kind = outgoing ? "google_conflict" : "google_update";
		const original = await expectQuestion(kind, keeper, past);
		const source = await other();
		await merge(keeper, source);
		const answer = (row: typeof original) => {
			const { hash, etag } = reviewPayload(row, kind);
			return answerGoogle(
				ctx,
				row,
				decision === "send_mine"
					? { action: "google_conflict", decision, hash, etag }
					: { action: "google_update", decision, hash, etag },
			);
		};
		// A merge also advances the local edit version. Its existing refresh
		// protects that edit independently of the contributor list.
		expect(await open(kind)).toEqual(original);
		await expect(answer(original)).rejects.toMatchObject({ code: "conflict" });
		const refreshed = await expectQuestion(kind, keeper, past, source);
		await answer(refreshed);
		await expectLink(keeper, keeper, past, source);
	},
);

it("keeps an extra's prior contributors private and answers the original hash after another merge", async () => {
	const { ctx, control } = fixture();
	const { keeper: extra, past, name } = await history();
	const keeper = await add();
	await send();
	await merge(keeper, extra);
	await send();
	const original = await expectQuestion("google_merged", keeper, extra, past);
	const { hash } = reviewPayload(original, "google_merged");
	const source = await other();
	await merge(keeper, source);
	await answerGoogle(ctx, original, { action: "google_merged", decision: "later", hash });
	const deferred = await expectQuestion("google_merged", keeper, extra, past, source);
	expect(reviewPayload(deferred, "google_merged")).toMatchObject({ hash, deferred: true });
	control.google.edit(name, { nicknames: [{ value: "Remote" }] });
	const another = await other();
	await merge(keeper, another);
	await expect(
		answerGoogle(ctx, deferred, { action: "google_merged", decision: "delete", hash }),
	).rejects.toMatchObject({ code: "conflict" });
	const refreshed = await expectQuestion("google_merged", keeper, extra, past, source, another);
	expect(reviewPayload(refreshed, "google_merged").hash).not.toBe(hash);
});

it("keeps the owner's deferred merge question and revision unchanged when its private list grows", async () => {
	const { ctx } = fixture();
	const keeper = await add();
	const extra = await other();
	await send();
	await merge(keeper, extra);
	await send();
	const original = await open("google_merged");
	const { hash } = reviewPayload(original, "google_merged");
	const later = { action: "google_merged", decision: "later", hash } as const;
	await answerGoogle(ctx, original, later);
	const deferred = await open("google_merged");
	expect(reviewPayload(deferred, "google_merged").deferred).toBe(true);
	expect(JSON.parse(deferred.payload_json).contributors).toEqual([keeper, extra].sort());
	const before = await ownerQuestion(original.id);
	const source = await other();
	await merge(keeper, source);
	await answerGoogle(ctx, deferred, later);
	const refreshed = await open("google_merged");
	expect(refreshed.id).toBe(original.id);
	expect(JSON.parse(refreshed.payload_json).contributors).toEqual([keeper, extra, source].sort());
	expect(await ownerQuestion(original.id)).toEqual(before);
});

it("defers a legacy received question without changing consent when only the list grows", async () => {
	const { ctx, control } = fixture();
	const { keeper, past, name } = await history();
	const legacy = await baseline(keeper);
	delete legacy.contributors;
	await ctx.db
		.updateTable("google_link")
		.set({ baseline_json: JSON.stringify(legacy) })
		.where("person_id", "=", keeper)
		.execute();
	control.google.edit(name, { nicknames: [{ value: "Remote" }] });
	await receive();
	const row = await expectQuestion("google_update", keeper);
	const { hash, etag } = reviewPayload(row, "google_update");
	const payload = JSON.parse(row.payload_json);
	delete payload.contributors;
	const old = { ...row, payload_json: JSON.stringify(payload) };
	await ctx.db
		.updateTable("review_item")
		.set({ payload_json: old.payload_json })
		.where("id", "=", row.id)
		.execute();
	// Simulate just the metadata upgrade of an old saved agreement.
	await ctx.db
		.updateTable("google_link")
		.set({ baseline_json: JSON.stringify({ ...legacy, contributors: [keeper, past].sort() }) })
		.where("person_id", "=", keeper)
		.execute();
	await answerGoogle(ctx, row, { action: "google_update", decision: "later", hash, etag });
	const deferred = await expectQuestion("google_update", keeper, past);
	expect(reviewPayload(deferred, "google_update")).toMatchObject({ hash, deferred: true });
	await answerGoogle(ctx, deferred, {
		action: "google_update",
		decision: "take_google",
		hash,
		etag,
	});
	await expectLink(keeper, keeper, past);
});

it("restores baselines, saved copies and private question lists from backup", async () => {
	const { ctx, control, runtime } = fixture();
	const { keeper, past, name } = await history();
	const next = await add();
	await merge(next, keeper);
	control.google.edit(name, { nicknames: [{ value: "Davy" }] });
	await receive();
	const row = await expectQuestion("google_update", next, keeper, past);
	const path = join(runtime.dataDir, "contributors.zip");
	await writeInstallationBackup(ctx, createWriteStream(path));
	const restored = await createTestRuntime();
	try {
		await restoreInstallationBackup(restored.ctx, path);
		const db = restored.ctx.db;
		const live = await db
			.selectFrom("google_link")
			.selectAll()
			.where("person_id", "=", next)
			.executeTakeFirstOrThrow();
		expect(JSON.parse(live.baseline_json).contributors).toEqual([keeper, past].sort());
		const change = await db
			.selectFrom("change_log")
			.select("after_json")
			.where("entity_type", "=", "merge")
			.where("entity_id", "=", keeper)
			.where("action", "=", "merge")
			.executeTakeFirstOrThrow();
		expect(JSON.parse(change.after_json ?? "{}").googleLinkBeforeMerge.baseline_json).toBe(
			live.baseline_json,
		);
		const question = await db
			.selectFrom("review_item")
			.select("payload_json")
			.where("id", "=", row.id)
			.executeTakeFirstOrThrow();
		expect(question.payload_json).toBe(row.payload_json);
	} finally {
		await restored.dispose();
	}
});

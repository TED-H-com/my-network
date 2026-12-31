import { expect, it, vi } from "vitest";
import { googleFixture } from "../../../test/helpers/google.ts";
import { contact, identity, person } from "../../../test/helpers/people.ts";
import { held } from "../../../tools/mock-upstream/testkit.ts";
import { googleImportJobSchema, type ImportDecision } from "../../shared/api.ts";
import { googleStatusSchema } from "../../shared/google.ts";
import * as imports from "../domain/import.ts";
import { getPerson, savePerson } from "../domain/people.ts";
import { claimJob, getJob, pruneJobs } from "../jobs/queue.ts";
import { googleImportJob, importKind, readGooglePreview, runGoogleImport } from "./import.ts";
import {
	cancelSend,
	googleStatus,
	googleWorker,
	queueGoogleImport,
	queueReceive,
	queueSend,
} from "./jobs.ts";
import { readAgreement, readBaseline } from "./mapping.ts";

const fixture = googleFixture();
const create = { position: 1, action: "new" } as const;

async function finish(id: string) {
	const { ctx } = fixture();
	await googleWorker(ctx).idle();
	return googleImportJob(ctx.db, id);
}

async function preview() {
	const { ctx } = fixture();
	const { id } = await queueGoogleImport(ctx, null);
	expect(await finish(id)).toMatchObject({ status: "done" });
	const result = await readGooglePreview(ctx.db);
	expect(result.previewId).toBe(id);
	return result;
}

async function importOne(decision: ImportDecision = create) {
	const { ctx } = fixture();
	const { previewId, contacts } = await preview();
	const { id } = await queueGoogleImport(ctx, { previewId, decisions: [decision] });
	expect(await finish(id)).toMatchObject({ status: "done", report: { failed: [], skipped: [] } });
	const link = await ctx.db.selectFrom("google_link").selectAll().executeTakeFirstOrThrow();
	return {
		contacts,
		saved: await getPerson(ctx.db, link.person_id),
		baseline: readBaseline(link.baseline_json),
	};
}

it("uses the display name and keeps text or year-only birthdays while ignoring empty objects", async () => {
	const { connect, control } = fixture();
	await connect();
	control.google.edit("people/lin", {
		names: [{ displayName: "林安 Faye Lin" }],
		birthdays: [
			{ text: "Spring festival" },
			{ date: { year: 1988 }, text: "Early 1988" },
			{ date: { year: 1991 } },
			{ date: {} },
			{},
		],
	});
	const { contacts, saved } = await importOne();
	expect(contacts).toMatchObject([
		{
			summary: { name: { local: "林安", latin: "Faye Lin" } },
			extras: [
				{ label: "Birthday", value: "Spring festival" },
				{ label: "Birthday", value: "Early 1988" },
				{ label: "Birthday", value: "1991" },
			],
		},
	]);
	expect(saved.note).toBe("生日: Spring festival\n生日: Early 1988\n生日: 1991");
});

it("rejects the entire preview when a null birthday follows a valid entry", async () => {
	const { ctx, connect, control, advance } = fixture();
	await connect();
	control.google.edit("people/amber", {
		names: [{ givenName: "Amber" }],
		birthdays: [{ text: "Spring festival" }, null],
	});
	const { id } = await queueGoogleImport(ctx, null);
	for (const delay of [0, 5000, 20000, 80000]) {
		advance(delay);
		await googleWorker(ctx).idle();
	}
	expect(await googleImportJob(ctx.db, id)).toMatchObject({
		status: "failed",
		error: "upstream_failed",
		reason: "malformed",
	});
	expect(await ctx.db.selectFrom("google_import").selectAll().execute()).toEqual([]);
});

it("keeps a nameless contact unnamed and omits blank details without shifting the saved email agreement", async () => {
	const { connect, control } = fixture();
	await connect();
	const email = { type: "home", value: "fern@example.test" };
	control.google.edit("people/fern", {
		emailAddresses: [{ type: "home", value: " " }, email],
		addresses: [{ formattedValue: " " }],
	});
	const { saved, baseline, contacts } = await importOne();
	expect(contacts).toMatchObject([{ counts: { contacts: 1 }, summary: { email: email.value } }]);
	expect(saved.name).toEqual({ local: "", latin: "" });
	expect(saved.contacts).toMatchObject([{ kind: "email", value: email.value }]);
	expect(baseline.emailAddresses).toMatchObject({
		contactIds: [saved.contacts[0]?.id],
		carried: { 0: email },
	});
});

it("agrees to a title without inventing an organization or scheduling a resend", async () => {
	const { connect, control } = fixture();
	await connect();
	control.google.edit("people/vale", {
		names: [{ unstructuredName: "Reed Vale", displayName: "Vale, Reed" }],
		organizations: [{ title: "Mentor" }],
	});
	const { saved, baseline } = await importOne();
	expect(saved.name).toEqual({ local: "", latin: "Reed Vale" });
	expect(saved.identities).toMatchObject([
		{ organization: null, titles: [{ title: { latin: "Mentor" } }] },
	]);
	expect(baseline.organizations).toMatchObject({
		mine: [{ name: "", title: "Mentor", department: "" }],
		carried: { 0: { name: "", title: "Mentor", department: "" } },
	});
	expect(baseline.organizations).not.toHaveProperty("resend");
});

it("matches the current organization when the merge target's primary job is in the past", async () => {
	const { ctx, connect, control } = fixture();
	await connect();
	const edit = person(
		{ latin: "Pine Reed" },
		{
			identities: [
				identity({ latin: "Grove" }, [], { isPrimary: true, isCurrent: false }),
				identity({ latin: "Kite" }, []),
			],
		},
	);
	const local = await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
	control.google.edit("people/reed", {
		names: [{ givenName: "Pine", familyName: "Reed" }],
		organizations: [{ name: "Kite" }],
	});
	const { saved, baseline } = await importOne({ position: 1, action: "merge", personId: local.id });
	expect(saved.identities.find((r) => r.isPrimary)?.isCurrent).toBe(false);
	expect(baseline.organizations).toMatchObject({
		mine: [{ name: "Kite" }],
		roleId: local.identities.find((r) => r.isCurrent)?.id,
	});
	expect(baseline.organizations).not.toHaveProperty("resend");
});

it("keeps a normalized email match pending for the first send when the merge retains local spelling", async () => {
	const { ctx, connect, control } = fixture();
	await connect();
	const mine = { type: "Desk", value: "Fern@example.test" };
	const remote = { type: "Desk", value: "fern@example.test" };
	const edit = person(
		{ latin: "Iris Fern" },
		{
			contacts: [contact("email", mine.value, { label: mine.type })],
		},
	);
	const local = await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
	control.google.edit("people/fern", {
		names: [{ givenName: "Iris", familyName: "Fern" }],
		emailAddresses: [remote],
	});
	const { saved, baseline } = await importOne({ position: 1, action: "merge", personId: local.id });
	expect(saved.contacts).toMatchObject([{ id: local.contacts[0]?.id, value: mine.value }]);
	expect(baseline.emailAddresses).toMatchObject({
		mine: [mine],
		google: [remote],
		carried: { 0: remote },
		resend: [remote],
	});
	const { id } = await queueSend(ctx);
	await googleWorker(ctx).idle();
	expect((await getJob(ctx.db, id)).status).toBe("done");
	expect(control.google.contacts.get("people/fern")?.emailAddresses).toEqual([mine]);
});

it("pairs the imported extension with its own saved detail when another desk shares the number", async () => {
	const { ctx, connect, control } = fixture();
	await connect();
	const number = "+886223456789";
	const edit = person(
		{ latin: "Iris Fern" },
		{
			contacts: [contact("phone", number, { label: "Desk", extension: "101" })],
		},
	);
	const local = await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
	const remote = { type: "Desk", value: `${number},102` };
	control.google.edit("people/fern", {
		names: [{ givenName: "Iris", familyName: "Fern" }],
		phoneNumbers: [remote],
	});
	const { saved, baseline } = await importOne({ position: 1, action: "merge", personId: local.id });
	expect(saved.contacts).toMatchObject([{ extension: "101" }, { extension: "102" }]);
	expect(baseline.phoneNumbers).toMatchObject({
		contactIds: saved.contacts.map((c) => c.id),
		mine: [{ value: `${number},101` }, remote],
		resend: [remote],
	});
	expect(readAgreement("phoneNumbers", baseline.phoneNumbers)?.carried).toEqual({ 1: remote });
});

async function onePreview() {
	const { connect, control } = fixture();
	await connect();
	control.google.edit("people/grove", { names: [{ familyName: "Grove" }] });
	return preview();
}

it("skips changed, deleted and renamed Google rows even when a rename keeps the preview etag", async () => {
	const {
		ctx,
		connect,
		control: { google },
	} = fixture();
	await connect();
	for (const familyName of ["Pine", "Fern", "Reed"])
		google.edit(`people/${familyName}`, { names: [{ familyName }] });
	const { previewId, contacts } = await preview();
	google.edit("people/Pine", { nicknames: [{ value: "New" }] });
	google.deleteContact("people/Fern");
	google.rename("people/Reed");
	const { id } = await queueGoogleImport(ctx, {
		previewId,
		decisions: contacts.map(({ position }) => ({ position, action: "new" })),
	});
	expect(await finish(id)).toMatchObject({
		status: "done",
		report: {
			created: [],
			merged: [],
			failed: [],
			skipped: [1, 2, 3],
			notices: [1, 2, 3].map((position) => ({ position, reason: "google_changed" })),
		},
	});
	expect(await ctx.db.selectFrom("person").select("id").execute()).toEqual([]);
	expect((await googleStatus(ctx)).unlinkedRead?.unlinked).toBe(3);
});

it("rejects an unknown position before reading labels or applying an earlier valid choice", async () => {
	const { ctx, control } = fixture();
	const pending = await onePreview();
	const start = control.requests.length;
	const { id } = await queueGoogleImport(ctx, {
		previewId: pending.previewId,
		decisions: [create, { position: 2, action: "skip" }],
	});
	expect(await finish(id)).toMatchObject({ status: "failed", error: "bad_request" });
	expect((await getJob(ctx.db, id)).lastError).toContain("Unknown contact position");
	expect(control.requests.slice(start)).toEqual([]);
	expect(await readGooglePreview(ctx.db)).toEqual(pending);
	expect(await ctx.db.selectFrom("person").select("id").execute()).toEqual([]);
});

it("skips explicit and omitted positions without fetching labels or contacts when nothing is chosen", async () => {
	const { ctx, connect, control } = fixture();
	await connect();
	for (const familyName of ["Pine", "Cedar"])
		control.google.edit(`people/${familyName}`, { names: [{ familyName }] });
	const { previewId } = await preview();
	const start = control.requests.length;
	const { id } = await queueGoogleImport(ctx, {
		previewId,
		decisions: [{ position: 1, action: "skip" }],
	});
	expect(await finish(id)).toEqual({
		status: "done",
		cancelled: false,
		saved: 0,
		report: { created: [], merged: [], failed: [], notices: [], skipped: [1, 2] },
	});
	expect(control.requests.slice(start)).toEqual([]);
	const status = await googleStatus(ctx);
	expect(status.importPreview).toBeUndefined();
	expect(status.unlinkedRead?.unlinked).toBe(2);
});

it("cancels a queued apply before reading Google and leaves its preview available", async () => {
	const { ctx, control } = fixture();
	const pending = await onePreview();
	const { id } = await queueGoogleImport(ctx, {
		previewId: pending.previewId,
		decisions: [create],
	});
	const start = control.requests.length;
	await cancelSend(ctx);
	expect(await finish(id)).toEqual({ status: "done", cancelled: true });
	expect(control.requests.slice(start)).toEqual([]);
	expect(await readGooglePreview(ctx.db)).toEqual(pending);
});

it.each([
	{ count: 1001, stage: "between pages" },
	{ count: 1, stage: "after the final page" },
])("cancelling $stage stops preview before another page or label request", async ({ count }) => {
	const { ctx, connect, control } = fixture();
	await connect();
	for (let i = 0; i < count; i++)
		control.google.edit(`people/leaf${i}`, { names: [{ familyName: `Leaf${i}` }] });
	const { id } = await queueGoogleImport(ctx, null);
	const start = control.requests.length;
	control.enqueue({}, { hold: "page" });
	const result = finish(id);
	await held(control, "page");
	try {
		await cancelSend(ctx);
	} finally {
		control.release("page");
	}
	expect(await result).toEqual({ status: "done", cancelled: true });
	expect(control.requests.slice(start).map((r) => r.path)).toEqual([
		"/token",
		"/v1/people/me/connections",
	]);
	const status = await googleStatus(ctx);
	expect(status.unlinkedRead).toBeUndefined();
	expect(status.importPreview).toBeUndefined();
	await expect(readGooglePreview(ctx.db)).rejects.toMatchObject({ code: "conflict" });
});

function claim(workerId: string) {
	const { ctx } = fixture();
	return claimJob(ctx, ctx.now().toISOString(), { workerId, kinds: [importKind], leaseMs: 60000 });
}

it.each(["cancel", "reclaim"])(
	"preserves the previous preview and count when workers %s the job during label lookup",
	async (action) => {
		const { ctx, control, advance } = fixture();
		const pending = await onePreview();
		const { unlinkedRead } = await googleStatus(ctx);
		advance(1000);
		control.google.edit("people/cedar", { names: [{ familyName: "Cedar" }] });
		const { id } = await queueGoogleImport(ctx, null);
		control.enqueue({}, {}, { hold: "labels" });
		const result = finish(id);
		await held(control, "labels");
		try {
			expect(control.requests.at(-1)?.path).toBe("/v1/contactGroups");
			if (action === "cancel") await cancelSend(ctx);
			else {
				// A successor can claim the queue entry before acquiring the Google lease.
				advance(60001);
				expect(await claim("successor")).toMatchObject({ id, attempts: 2 });
			}
		} finally {
			control.release("labels");
		}
		if (action === "cancel") expect(await result).toEqual({ status: "done", cancelled: true });
		else {
			expect(await result).toEqual({ status: "running" });
			expect(await getJob(ctx.db, id)).toMatchObject({ attempts: 2, result: null });
		}
		expect(await readGooglePreview(ctx.db)).toEqual(pending);
		expect((await googleStatus(ctx)).unlinkedRead).toEqual(unlinkedRead);
	},
);

it("propagates the original abort reason from an interrupted Google read without checkpointing", async () => {
	const { ctx, connect, control } = fixture();
	await connect();
	const { id } = await queueGoogleImport(ctx, null);
	const job = await claim("reader");
	expect.assert(job);
	const controller = new AbortController();
	control.enqueue({}, { hold: "connections" });
	const result = runGoogleImport(ctx, {
		id,
		kind: job.kind,
		attempt: job.attempts,
		maxAttempts: job.maxAttempts,
		signal: controller.signal,
	});
	await held(control, "connections");
	try {
		controller.abort();
		await expect(result).rejects.toBe(controller.signal.reason);
	} finally {
		control.release("connections");
	}
	expect((await getJob(ctx.db, id)).result).toBeNull();
	expect((await googleStatus(ctx)).importPreview).toBeUndefined();
});

async function status() {
	return googleStatusSchema.parse(
		await (await fixture().client.request("/api/google/status")).json(),
	);
}

async function emptyPreview() {
	const { ctx } = fixture();
	const { id } = await queueGoogleImport(ctx, null);
	expect(await finish(id)).toEqual({ status: "done", count: 0, cancelled: false });
	const empty = { count: 0, at: ctx.now().toISOString() };
	expect((await status()).importPreview).toEqual(empty);
	return empty;
}

it("keeps an empty preview and its check time after job cleanup until another preview runs", async () => {
	const { ctx, control, connect, advance } = fixture();
	await connect();
	const empty = await emptyPreview();
	advance(1000);
	await pruneJobs(ctx.db, ctx.now().toISOString());
	expect((await status()).importPreview).toEqual(empty);
	await expect(readGooglePreview(ctx.db)).rejects.toMatchObject({ code: "conflict" });
	control.google.edit("people/reed", { names: [{ familyName: "Reed" }] });
	const { previewId } = await preview();
	expect((await status()).importPreview).toEqual({ count: 1, at: ctx.now().toISOString() });
	const { id } = await queueGoogleImport(ctx, { previewId, decisions: [create] });
	expect(await finish(id)).toMatchObject({ cancelled: false, saved: 1 });
	expect((await status()).unlinkedRead?.unlinked).toBe(0);
	expect((await status()).importPreview).toBeUndefined();
});

it("hides an empty preview and its full-read count after an account change without links", async () => {
	const { client, connect, control } = fixture();
	await connect();
	await emptyPreview();
	await client.request("/api/google/disconnect", { method: "POST" });
	control.google.email = "other@example.test";
	await connect();
	const next = await status();
	expect(next.accountMismatch).toBe(false);
	expect(next.importPreview).toBeUndefined();
	expect(next.unlinkedRead).toBeUndefined();
});

it("cancels before the first preview page without keeping an older empty result", async () => {
	const { ctx, control, connect } = fixture();
	await connect();
	await emptyPreview();
	const start = control.requests.length;
	const { id } = await queueGoogleImport(ctx, null);
	expect((await status()).importPreview).toBeUndefined();
	await cancelSend(ctx);
	expect(await finish(id)).toEqual({ status: "done", cancelled: true });
	expect(control.requests.slice(start)).toEqual([]);
	expect((await status()).importPreview).toBeUndefined();
});

it("requires an explicit cancellation flag on a completed import response and refuses one elsewhere", () => {
	expect(googleImportJobSchema.safeParse({ status: "done", count: 0 }).success).toBe(false);
	for (const status of ["queued", "running", "failed"] as const) {
		expect(googleImportJobSchema.safeParse({ status }).success).toBe(true);
		expect(googleImportJobSchema.safeParse({ status, cancelled: false }).success).toBe(false);
		expect(googleImportJobSchema.safeParse({ status, saved: 0 }).success).toBe(false);
	}
});

it("counts creations and merges before a stop and skips all remaining positions", async () => {
	const { ctx, control, connect } = fixture();
	await connect();
	const local = await savePerson(
		ctx,
		null,
		{ edit: person({ latin: "Maple" }), baseUpdatedAt: null },
		"owner",
	);
	for (const familyName of ["Fern", "Maple", "Pine", "Elm"])
		control.google.edit(`people/${familyName}`, { names: [{ familyName }] });
	const { previewId } = await preview();
	const { id } = await queueGoogleImport(ctx, {
		previewId,
		decisions: [
			create,
			{ position: 2, action: "merge", personId: local.id },
			{ position: 3, action: "new" },
			{ position: 4, action: "new" },
		],
	});
	const original = imports.reportSave;
	using spy = vi.spyOn(imports, "reportSave").mockImplementation(async (...args) => {
		const saved = await original(...args);
		if (spy.mock.calls.length === 2) await cancelSend(ctx);
		return saved;
	});
	expect(await finish(id)).toEqual({
		status: "done",
		cancelled: true,
		saved: 2,
		report: {
			created: [{ position: 1, personId: expect.any(String) }],
			merged: [{ position: 2, personId: local.id }],
			skipped: [3, 4],
			failed: [],
			notices: [],
		},
	});
	expect(await ctx.db.selectFrom("google_link").select("person_id").execute()).toHaveLength(2);
	expect((await status()).importPreview).toBeUndefined();
	expect((await status()).unlinkedRead?.unlinked).toBe(2);
});

it("reads a completed preview stored before the cancellation flag was added", async () => {
	const { ctx } = fixture();
	const { previewId } = await onePreview();
	await ctx.db
		.updateTable("job")
		.set({ result_json: JSON.stringify({ count: 1 }) })
		.where("id", "=", previewId)
		.execute();
	expect(await googleImportJob(ctx.db, previewId)).toEqual({
		status: "done",
		count: 1,
		cancelled: false,
	});
});

it("reports a stopped apply with zero saved when cancellation lands during the first lookup", async () => {
	const { ctx, control } = fixture();
	const { previewId } = await onePreview();
	const { id } = await queueGoogleImport(ctx, { previewId, decisions: [create] });
	control.enqueue({}, {}, { hold: "first" });
	const result = finish(id);
	await held(control, "first");
	try {
		await cancelSend(ctx);
	} finally {
		control.release("first");
	}
	expect(await result).toEqual({
		status: "done",
		cancelled: true,
		saved: 0,
		report: { created: [], merged: [], skipped: [1], failed: [], notices: [] },
	});
	expect(await ctx.db.selectFrom("person").select("id").execute()).toEqual([]);
	expect((await status()).importPreview).toBeUndefined();
});

it("distinguishes an empty preview from a full receive and hides its check time on mismatch", async () => {
	const { ctx, client, control, connect, advance } = fixture();
	await connect();
	await queueReceive(ctx);
	await googleWorker(ctx).idle();
	expect((await status()).lastReceive?.unlinked).toBe(0);
	expect((await status()).importPreview).toBeUndefined();
	advance(1000);
	const empty = await emptyPreview();
	expect((await status()).lastReceive?.fullReadAt).toBe(empty.at);
	await client.request("/api/google/disconnect", { method: "POST" });
	control.google.email = "other@example.test";
	await connect();
	const next = await status();
	expect(next.accountMismatch).toBe(true);
	expect(next.importPreview).toBeUndefined();
	expect(next.lastReceive?.fullReadAt).toBeUndefined();
	expect(next.lastReceive?.unlinked).toBeUndefined();
});

it("keeps a nonempty preview count in Last receive only for its account without links", async () => {
	const { ctx, client, control, connect, advance } = fixture();
	await connect();
	// A cancelled first receive leaves a result but no cursor or links to bind the account.
	await queueReceive(ctx);
	await cancelSend(ctx);
	await googleWorker(ctx).idle();
	expect((await status()).lastReceive?.cancelled).toBe(true);
	advance(1000);
	control.google.edit("people/reed", { names: [{ familyName: "Reed" }] });
	await preview();
	const count = { unlinked: 1, fullReadAt: ctx.now().toISOString() };
	expect((await status()).lastReceive).toMatchObject(count);
	await client.request("/api/google/disconnect", { method: "POST" });
	await connect();
	expect((await status()).lastReceive).toMatchObject(count);
	await queueReceive(ctx);
	await cancelSend(ctx);
	await googleWorker(ctx).idle();
	expect((await status()).lastReceive).toMatchObject(count);
	await client.request("/api/google/disconnect", { method: "POST" });
	control.google.email = "other@example.test";
	await connect();
	const next = await status();
	expect(next.accountMismatch).toBe(false);
	expect(next.importPreview).toBeUndefined();
	expect.soft(next.lastReceive?.unlinked).toBeUndefined();
	expect.soft(next.lastReceive?.fullReadAt).toBeUndefined();
	const cancelled = await queueReceive(ctx);
	await cancelSend(ctx);
	await googleWorker(ctx).idle();
	expect((await getJob(ctx.db, cancelled.id)).result).not.toHaveProperty("unlinked");
	advance(1000);
	control.google.contacts.clear();
	await queueReceive(ctx);
	await googleWorker(ctx).idle();
	expect((await status()).lastReceive).toMatchObject({
		unlinked: 0,
		fullReadAt: ctx.now().toISOString(),
	});
});

it("drops the previous account's standalone preview count when the new receive is cancelled", async () => {
	const { ctx, client, control, connect } = fixture();
	await connect();
	control.google.edit("people/fern", { names: [{ familyName: "Fern" }] });
	await preview();
	expect((await status()).unlinkedRead?.unlinked).toBe(1);
	await client.request("/api/google/disconnect", { method: "POST" });
	control.google.email = "other@example.test";
	await connect();
	await queueReceive(ctx);
	await cancelSend(ctx);
	await googleWorker(ctx).idle();
	const next = await status();
	expect(next.lastReceive?.cancelled).toBe(true);
	expect(next.unlinkedRead).toBeUndefined();
});

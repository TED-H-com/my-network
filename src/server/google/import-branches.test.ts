import { expect, it } from "vitest";
import { googleFixture } from "../../../test/helpers/google.ts";
import { contact, identity, person } from "../../../test/helpers/people.ts";
import { held } from "../../../tools/mock-upstream/testkit.ts";
import type { ImportDecision } from "../../shared/api.ts";
import { getPerson, savePerson } from "../domain/people.ts";
import { claimJob, getJob } from "../jobs/queue.ts";
import { googleImportJob, importKind, readGooglePreview, runGoogleImport } from "./import.ts";
import { cancelSend, googleStatus, googleWorker, queueGoogleImport, queueSend } from "./jobs.ts";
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

it("uses the display name and keeps text or year-only birthdays while ignoring empty and malformed entries", async () => {
	const { connect, control } = fixture();
	await connect();
	control.google.edit("people/lin", {
		names: [{ displayName: "林安 Faye Lin" }],
		birthdays: [
			{ text: "Spring festival" },
			{ date: { year: 1988 }, text: "Early 1988" },
			{ date: { year: 1991 } },
			{ date: {} },
			null,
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
	expect((await googleStatus(ctx)).unlinkedRead).toBeUndefined();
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
	const result = runGoogleImport(
		ctx,
		{
			id,
			kind: job.kind,
			attempt: job.attempts,
			maxAttempts: job.maxAttempts,
			signal: controller.signal,
		},
		job.payload,
	);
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

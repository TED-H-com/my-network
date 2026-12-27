import { expect, it } from "vitest";
import { googleLeaseFixture } from "../../../test/helpers/google-lease.ts";
import { contact, identity, person } from "../../../test/helpers/people.ts";
import { googleBusyMessage } from "../../shared/google.ts";
import { deletePerson } from "../domain/lifecycle.ts";
import { getPerson } from "../domain/people.ts";
import { reviewPayload } from "../domain/review.ts";
import { readSetting, writeSetting } from "../domain/settings.ts";
import { createTag } from "../domain/tags.ts";
import { getJob } from "../jobs/queue.ts";
import { instant } from "./incoming.ts";
import { cancelSend, googleWorker, queueReceive } from "./jobs.ts";
import { readBaseline } from "./mapping.ts";
import { answerGoogle } from "./sync.ts";

const { fixture, add, send, receive, link, questions, duringHold } = googleLeaseFixture();
const david = { local: "王大明", latin: "David Wang" };
const listing = "/v1/people/me/connections";
const lookup = "/v1/people:batchGet";
const state = () => readSetting(fixture().ctx.db, "googleRun");

async function sent(edit = person(david)) {
	const id = await add(edit);
	await send();
	const original = await link(id);
	const { ctx, control } = fixture();
	return {
		...fixture(),
		id,
		original,
		detail: () => getPerson(ctx.db, id),
		patch: (fields: Record<string, unknown>) =>
			control.google.edit(original.resource_name, fields).person,
	};
}

async function update() {
	expect(await receive()).toMatchObject({ changed: 1, deleted: 0 });
	const [row] = await questions();
	expect.assert(row);
	expect(row).toMatchObject({ kind: "google_update", status: "open" });
	const { received, etag, hash } = reviewPayload(row, "google_update");
	expect.assert(received);
	return {
		received,
		take: () =>
			answerGoogle(fixture().ctx, row, {
				action: "google_update",
				decision: "take_google",
				etag,
				hash,
			}),
	};
}

it("treats a timestamp without a fraction as zero nanoseconds into the second", () => {
	expect(instant("2026-05-01T20:00:00+08:00")).toBe(instant("2026-05-01T12:00:00.000000001Z") - 1n);
});

it("pairs the translated primary employer with its changed title after a language switch", async () => {
	const { ctx, patch } = await sent(
		person(david, {
			identities: [identity({ local: "北方", latin: "North" }, [{ latin: "Director" }])],
		}),
	);
	await writeSetting(ctx.db, ctx.now().toISOString(), "preferences", {
		...(await readSetting(ctx.db, "preferences")),
		language: "en",
	});
	patch({ organizations: [{ name: "North 北方", title: "Chair" }] });
	const { received } = await update();
	expect(received.before).toEqual({
		organization: { entries: [{ name: "北方 North", title: "Director" }] },
	});
	expect(received.after).toEqual({
		organization: { entries: [{ name: "North 北方", title: "Chair" }] },
	});
	expect(received.manual).toEqual(["organization"]);
});

it("clears a removed primary nickname and routes a work fax with extension to the primary role", async () => {
	const { patch, detail } = await sent(
		person(david, {
			nickname: "Dave",
			identities: [identity({ latin: "North" }, [])],
		}),
	);
	const fax = { type: "workFax", value: "+886223456789,42" };
	patch({ nicknames: [], phoneNumbers: [fax] });
	const { received, take } = await update();
	expect(received.before.nickname).toEqual({ entries: [], removed: [{ value: "Dave" }] });
	expect(received.after.nickname).toEqual({ entries: [] });
	expect(received.manual).toEqual([]);
	expect(received.destinations).toEqual([{ value: fax.value, role: "North" }]);
	await take();
	expect(await detail()).toMatchObject({
		nickname: "",
		contacts: [],
		identities: [
			{ contacts: [{ kind: "fax", label: "公司傳真", value: "+886223456789", extension: "42" }] },
		],
	});
});

it("leaves blank and oversized details, reading and nickname for manual editing while taking a valid email", async () => {
	const { patch, detail } = await sent(person(david, { reading: "Wang", nickname: "Dave" }));
	const long = "明".repeat(201);
	const emails = [
		{ type: "home", value: "  " },
		{ type: "home", value: "a".repeat(2001) },
		{ type: "home", value: "david@example.com" },
	];
	patch({
		names: [{ familyName: "王大明 David Wang", phoneticFamilyName: long }],
		nicknames: [{ value: long }],
		emailAddresses: emails,
	});
	const { received, take } = await update();
	expect(received.manual).toEqual(["name", "nickname", "emails"]);
	expect(received.after.emails).toEqual({ entries: [], added: emails });
	expect(received.destinations).toEqual([{ value: "david@example.com", role: null }]);
	await take();
	expect(await detail()).toMatchObject({
		reading: "Wang",
		nickname: "Dave",
		contacts: [{ kind: "email", value: "david@example.com" }],
	});
});

it("fills the last personal slot and leaves only the excess website without a destination", async () => {
	const { patch, detail } = await sent(
		person(david, {
			contacts: Array.from({ length: 99 }, (_, i) => contact("email", `david${i}@example.com`)),
		}),
	);
	const urls = [{ value: "https://example.org" }, { value: "https://example.com" }];
	patch({ urls });
	const { received, take } = await update();
	expect(received.after.websites).toEqual({ entries: [], added: urls });
	expect(received.manual).toEqual(["websites"]);
	expect(received.destinations).toEqual([{ value: "https://example.org", role: null }]);
	await take();
	const { contacts } = await detail();
	expect(contacts).toHaveLength(100);
	expect(contacts.filter((c) => c.kind === "website")).toMatchObject([
		{ value: "https://example.org" },
	]);
});

it("shows the 201st managed label for manual editing without displacing any existing tag", async () => {
	const { ctx, control } = fixture();
	const tags = Array.from(
		{ length: 200 },
		(_, i) => ({ name: `區域 ${i}`, category: "region", source: "user" }) as const,
	);
	const id = await add(person(david, { tags }));
	const before = await getPerson(ctx.db, id);
	const group = (tag: { name: string; id: string }) =>
		control.google.addGroup(tag.name, [{ key: "myNetworkTag", value: tag.id }]).resourceName;
	const existing = before.tags.map(group);
	await send();
	const extra = group(await createTag(ctx, { name: "East", category: "region" }, "owner"));
	control.google.edit((await link(id)).resource_name, {
		memberships: ["contactGroups/myContacts", ...existing, extra].map(
			(contactGroupResourceName) => ({ contactGroupMembership: { contactGroupResourceName } }),
		),
	});
	const { received, take } = await update();
	expect(received.before.labels).toEqual([]);
	expect(received.after.labels).toEqual(["East"]);
	expect(received.manual).toEqual(["labels"]);
	await take();
	expect((await getPerson(ctx.db, id)).tags).toEqual(before.tags);
});

it("rejects a repeated page token before requesting a third page or saving any changes", async () => {
	const { ctx, control, patch, id, original } = await sent();
	await receive();
	const before = await state();
	const changed = patch({ nicknames: [{ value: "Dave" }] });
	const start = control.requests.length;
	control.enqueue(
		{},
		{ value: { connections: [changed], nextPageToken: "again" } },
		{ value: { nextPageToken: "again" } },
	);
	const job = await queueReceive(ctx);
	await ctx.db.updateTable("job").set({ max_attempts: 1 }).where("id", "=", job.id).execute();
	await googleWorker(ctx).idle();
	expect(await getJob(ctx.db, job.id)).toMatchObject({
		status: "failed",
		lastError: "Google returned an incomplete response",
	});
	expect(control.requests.slice(start).map((r) => r.path)).toEqual(["/token", listing, listing]);
	expect((await state()).syncToken).toBe(before.syncToken);
	expect(await link(id)).toEqual(original);
	expect(await questions()).toEqual([]);
});

it("uses the live renamed copy over a tombstone for its previous name on another page", async () => {
	const { id, control, original } = await sent();
	await receive();
	const old = original.resource_name;
	const name = control.google.rename(old);
	const { person } = control.google.edit(name, { nicknames: [{ value: "Dave" }] });
	control.enqueue(
		{},
		{
			value: {
				connections: [{ resourceName: old, metadata: { deleted: true } }],
				nextPageToken: "next",
			},
		},
		{
			value: {
				connections: [
					{ ...person, metadata: { ...person.metadata, previousResourceNames: [old] } },
				],
				nextSyncToken: "done",
			},
		},
	);
	const { received } = await update();
	expect(received.after.nickname).toEqual({ entries: [], added: [{ value: "Dave" }] });
	expect(await questions()).toHaveLength(1);
	expect(await link(id)).toMatchObject({
		resource_name: name,
		baseline_json: original.baseline_json,
	});
});

it("keeps a newer sync token when Google rejects the previous token with 400", async () => {
	const { ctx, control } = fixture();
	await receive();
	const before = await state();
	expect(before.syncToken).toBeTruthy();
	const start = control.requests.length;
	control.enqueue({}, { hold: "request", status: 400 });
	const job = await queueReceive(ctx);
	const running = googleWorker(ctx).idle();
	await duringHold(listing, () =>
		writeSetting(ctx.db, ctx.now().toISOString(), "googleRun", { ...before, syncToken: "newer" }),
	);
	await running;
	expect(await getJob(ctx.db, job.id)).toMatchObject({
		status: "queued",
		lastError: googleBusyMessage,
	});
	expect(await state()).toEqual({ ...before, syncToken: "newer" });
	expect(control.requests.slice(start).map((r) => r.path)).toEqual(["/token", listing]);
});

it.each(["listing", "reservation"])(
	"cancelling during %s prevents the next missing-contact lookup",
	async (stage) => {
		const { ctx, control } = fixture();
		const id = await add();
		const owner = await add(person({ local: "林美晴", latin: "Meiching Lin" }));
		await send();
		const old = (await link(id)).resource_name;
		const target = (await link(owner)).resource_name;
		control.google.fold(old, target);
		await send();
		await deletePerson(ctx, owner, { deleteCards: false }, "owner");
		const original = await link(id);
		expect(readBaseline(original.baseline_json).sharedReservation).toBe(target);
		const pending = await questions();
		control.google.rename(target);
		// Expire the reservation's redirect but leave the folded name resolvable.
		control.google.edit(target, {});
		control.google.deleteContact(target);
		const start = control.requests.length;
		if (stage === "listing") control.enqueue({}, { hold: "request" });
		else control.enqueue({}, {}, { hold: "request" });
		const running = receive();
		await duringHold(stage === "listing" ? listing : lookup, () => cancelSend(ctx));
		expect(await running).toMatchObject({ cancelled: true, changed: 0, deleted: 0 });
		expect(control.requests.slice(start).map((r) => r.path)).toEqual(
			stage === "listing" ? ["/token", listing] : ["/token", listing, lookup],
		);
		expect(await link(id)).toEqual(original);
		expect(await questions()).toEqual(pending);
		expect((await state()).syncToken).toBeUndefined();
	},
);

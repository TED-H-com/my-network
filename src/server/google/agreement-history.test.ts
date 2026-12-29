import { expect, it } from "vitest";
import { googleLeaseFixture } from "../../../test/helpers/google-lease.ts";
import { contact, identity, person } from "../../../test/helpers/people.ts";
import { editFromDetail, type PersonEdit } from "../../shared/edit.ts";
import { archivePerson, deletePerson } from "../domain/lifecycle.ts";
import { mergePeople, undoMergePeople } from "../domain/merge.ts";
import { projectedValues, transferred } from "../domain/merge-values.ts";
import { getPerson, savePerson } from "../domain/people.ts";
import { reviewPayload } from "../domain/review.ts";
import { answerReviewItem } from "../domain/review-actions.ts";
import { type Fields, fieldNames, mask } from "./fields.ts";
import { eraseBaseline } from "./mapping.ts";

const { fixture, add, send, receive, link, questions, conflict, duringHold } = googleLeaseFixture();
const david = { latin: "David Wang" };
const meiching = { latin: "Meiching Lin" };
const evan = { latin: "Evan Chen" };
const own = "+886912111222";
const second = "+886911555666";
const third = "+886955000111";
const replacement = "+886933777888";
const mobile = (value: string) => ({ type: "Mobile", value });
const phones = (...numbers: string[]) => numbers.map((value) => contact("mobile", value));
const read = ["POST /token", "GET /v1/contactGroups", "GET /v1/people:batchGet"];
const update = "/v1/people:batchUpdateContacts";

function requests() {
	const { control } = fixture();
	const start = control.requests.length;
	return () => control.requests.slice(start).map(({ method, path }) => `${method} ${path}`);
}

async function sendUpdate(name: string, changes: Fields) {
	const { control } = fixture();
	const before = control.google.contacts.get(name);
	expect.assert(before);
	const fields = Object.fromEntries(fieldNames.map((key) => [key, before[key] ?? []]));
	const calls = requests();
	control.enqueue({}, {}, {}, { hold: "request" });
	const sending = send();
	await duringHold(update, async () => {
		expect(control.requests.at(-1)?.body).toEqual({
			contacts: {
				[name]: {
					...fields,
					...changes,
					resourceName: name,
					etag: before.etag,
					metadata: { sources: [{ type: "CONTACT", id: name.slice(7), etag: before.etag }] },
				},
			},
			updateMask: mask,
			readMask: `${mask},metadata`,
			sources: ["READ_SOURCE_TYPE_CONTACT"],
		});
	});
	expect(await sending).toMatchObject({ updated: 1, conflicts: 0, failed: 0 });
	expect(calls()).toEqual([...read, `POST ${update}`]);
	expect(control.google.contacts.get(name)).toMatchObject(changes);
}

async function setup(extra: Partial<PersonEdit> = {}) {
	const keeper = await add(person(david, extra));
	expect(await send()).toMatchObject({ created: 1 });
	const name = (await link(keeper)).resource_name;
	const { ctx, control } = fixture();
	const saved = async () => JSON.parse((await link(keeper)).baseline_json);
	async function restore(baseline: Fields) {
		await ctx.db
			.updateTable("google_link")
			.set({ baseline_json: JSON.stringify(baseline) })
			.where("person_id", "=", keeper)
			.execute();
	}
	async function edit(change: (edit: PersonEdit) => void) {
		const current = await getPerson(ctx.db, keeper);
		const edit = editFromDetail(current);
		change(edit);
		await savePerson(ctx, keeper, { edit, baseUpdatedAt: current.updatedAt }, "owner");
	}
	return { keeper, name, ctx, control, saved, restore, edit };
}

async function erase(id: string) {
	const calls = requests();
	await deletePerson(fixture().ctx, id, { deleteCards: true }, "owner");
	expect(calls()).toEqual([]);
}

async function decide(decision: "take_google" | "keep_google") {
	const { row, answer } = await conflict();
	await answerReviewItem(fixture().ctx, row.id, { ...answer, decision }, "owner");
	return reviewPayload(row, "google_conflict");
}

async function mergedPhones(two = false) {
	const data = await setup({ contacts: phones(own) });
	const { keeper, ctx, saved } = data;
	const source = await add(person(meiching, { contacts: phones(second) }));
	const other = two ? await add(person(evan, { contacts: phones(third) })) : undefined;
	await mergePeople(ctx, keeper, source, "owner");
	if (other) await mergePeople(ctx, keeper, other, "owner");
	expect(await send()).toMatchObject({ updated: 1 });
	const merged = (await saved()).phoneNumbers;
	expect(merged.google).toEqual((two ? [own, second, third] : [own, second]).map(mobile));
	if (other) await undoMergePeople(ctx, other, "owner");
	await undoMergePeople(ctx, source, "owner");
	return { ...data, source, other, merged };
}

async function takeReplacement(two = false) {
	const data = await mergedPhones(two);
	const { control, name, saved, merged } = data;
	const rows = [mobile(replacement), ...merged.google.slice(1)];
	const time = control.google.edit(name, { phoneNumbers: rows }).person.metadata.sources[0]
		?.updateTime;
	expect(await receive()).toMatchObject({ changed: 1 });
	const payload = await decide("take_google");
	expect(payload.received).toEqual({
		before: { phones: { entries: [], removed: [mobile(own)] } },
		after: { phones: { entries: [], added: [mobile(replacement)] } },
		manual: [],
		destinations: [{ value: replacement, role: null }],
		updateTime: time,
	});
	const taken = (await saved()).phoneNumbers;
	expect(taken).toEqual({
		google: rows,
		mine: [mobile(replacement)],
		resend: [mobile(replacement)],
		language: merged.language,
		written: expect.any(String),
		updateTime: time,
		contactIds: [expect.any(String)],
		removals: Object.fromEntries(
			merged.contactIds
				.slice(1)
				.map((contactId: string, i: number) => [i + 1, { contactId, written: merged.written }]),
		),
	});
	return { ...data, taken };
}

const marker = {
	managed: true,
	salt: expect.stringMatching(/^[\w-]{22}$/),
	digest: expect.stringMatching(/^[\w-]{43}$/),
	identity: expect.stringMatching(/^[\w-]{43}$/),
};

it("keeps the other pending removal through the first deletion and both salted markers through the second", async () => {
	const { source, other, saved, taken, name, merged } = await takeReplacement(true);
	expect.assert(other);
	await erase(source);
	const one = (await saved()).phoneNumbers;
	expect(one).toEqual({
		...taken,
		google: [mobile(replacement), {}, mobile(third)],
		removals: { 2: taken.removals[2] },
		redacted: { 1: marker },
	});
	await erase(other);
	const both = await saved();
	expect(both.phoneNumbers).toEqual({
		...one,
		google: [mobile(replacement), {}, {}],
		removals: undefined,
		redacted: { 1: one.redacted[1], 2: marker },
	});
	expect(both.phoneNumbers.redacted[2].salt).not.toBe(one.redacted[1].salt);
	const history = JSON.stringify([both, await questions()]);
	for (const value of [second, third, ...merged.contactIds.slice(1)])
		expect(history).not.toContain(value);
	await sendUpdate(name, { phoneNumbers: [mobile(replacement)] });
	expect((await saved()).phoneNumbers).toEqual({
		...taken,
		google: [mobile(replacement)],
		removals: undefined,
		resend: undefined,
		updateTime: expect.any(String),
		written: expect.any(String),
	});
});

it("shows an empty local side when Google already removed the pending number and Keep mine needs no write", async () => {
	const { keeper, source, name, control, ctx, saved, taken } = await takeReplacement();
	const { person: remote } = control.google.edit(name, { phoneNumbers: [mobile(replacement)] });
	const calls = requests();
	expect(await receive()).toMatchObject({ changed: 1 });
	const open = (await questions()).filter((q) => q.status === "open");
	expect(open.map((q) => [q.kind, q.person_id])).toEqual([["google_update", keeper]]);
	const row = open[0];
	expect.assert(row);
	const payload = reviewPayload(row, "google_update");
	const { hash, etag } = payload;
	const updateTime = remote.metadata.sources[0]?.updateTime;
	expect(payload).toEqual({
		contributors: [keeper, source].sort(),
		resourceName: name,
		etag: remote.etag,
		hash: expect.any(String),
		previewHash: expect.any(String),
		proposalHash: expect.any(String),
		deferred: false,
		agreements: {
			phones: { written: taken.written },
			[taken.removals[1].contactId]: { written: taken.removals[1].written },
		},
		mine: { phones: { entries: [] } },
		google: { phones: { entries: [] } },
		received: {
			before: { phones: { entries: [], removed: [mobile(second)] } },
			after: { phones: { entries: [] } },
			manual: ["phones"],
			destinations: [],
			updateTime,
		},
	});
	await answerReviewItem(
		ctx,
		row.id,
		{ action: "google_update", decision: "keep_mine", hash, etag },
		"owner",
	);
	expect(calls()).toEqual([
		"POST /token",
		"GET /v1/people/me/connections",
		"GET /v1/contactGroups",
		"POST /token",
		"GET /v1/people:batchGet",
		"GET /v1/contactGroups",
	]);
	await erase(source);
	expect((await saved()).phoneNumbers).toEqual({
		...taken,
		google: [mobile(replacement)],
		removals: undefined,
		resend: undefined,
		updateTime,
		written: expect.any(String),
	});
	expect(JSON.stringify(await questions())).not.toContain(second);
});

it("asks before a missing returned number could be confused with two new Google numbers", async () => {
	const { keeper, source, name, control, ctx, saved } = await mergedPhones();
	await archivePerson(ctx, source, "owner");
	const before = await saved();
	const rows = [own, third, replacement].map(mobile);
	const { person: remote } = control.google.edit(name, { phoneNumbers: rows });
	const calls = requests();
	expect(await send()).toMatchObject({ updated: 0, conflicts: 1 });
	expect(calls()).toEqual(read);
	const { row } = await conflict();
	expect(row.person_id).toBe(keeper);
	const payload = reviewPayload(row, "google_conflict");
	expect(payload.mine).toEqual({ phones: { entries: [], orderOnly: true } });
	expect(payload.google).toEqual(payload.mine);
	expect(payload.take).toEqual({
		before: { phones: { entries: [], removed: [mobile(second)] } },
		after: { phones: { entries: [], added: rows.slice(1) } },
		manual: ["phones"],
		destinations: rows.slice(1).map(({ value }) => ({ value, role: null })),
		updateTime: remote.metadata.sources[0]?.updateTime,
	});
	expect(await saved()).toEqual(before);
	expect(control.google.contacts.get(name)?.phoneNumbers).toEqual(rows);
});

it("filters a merged number from Take's resend list while retaining the keeper's relabel", async () => {
	const { ctx, keeper, name, control, saved, edit } = await setup({ contacts: phones(own) });
	const source = await add(person(meiching, { contacts: phones(second) }));
	await mergePeople(ctx, keeper, source, "owner");
	await send();
	const desk = { type: "Desk", value: own };
	const rows = [desk, mobile(second)];
	// A new local number still needs sending after Take accepts the relabel.
	await edit((e) => {
		e.contacts.push(contact("mobile", third));
	});
	control.google.edit(name, { phoneNumbers: rows });
	expect(await receive()).toMatchObject({ changed: 1 });
	const payload = await decide("take_google");
	expect(payload.received?.before).toEqual({ phones: { entries: [mobile(own)] } });
	expect(payload.received?.after).toEqual({ phones: { entries: [desk] } });
	const taken = (await saved()).phoneNumbers;
	expect(taken.resend).toEqual(rows);
	await undoMergePeople(ctx, source, "owner");
	await erase(source);
	const after = await saved();
	expect(after.phoneNumbers).toEqual({
		...taken,
		mine: [desk, mobile(third)],
		google: [desk, {}],
		resend: [desk],
		returned: [],
		contactIds: [taken.contactIds[0], taken.contactIds[2]],
		redacted: { 1: marker },
	});
	expect(JSON.stringify([after, await questions()])).not.toContain(second);
	await sendUpdate(name, { phoneNumbers: [desk, mobile(third)] });
});

const north = (department = "") =>
	identity({ latin: "North" }, [{ latin: "Buyer" }], {
		department: { local: "", latin: department },
		isPrimary: true,
	});
const south = () => identity({ latin: "South" }, [{ latin: "Director" }], { isPrimary: true });
const dept = "Private Dept";

it("keeps the partially hidden employer unchanged when deleting an unrelated phone owner", async () => {
	const { ctx, keeper, saved, name } = await setup({
		contacts: phones(own),
		identities: [north()],
	});
	const first = await add(
		person(meiching, { identities: [north(dept)], contacts: phones(second) }),
	);
	const other = await add(person(evan, { contacts: phones(third) }));
	await mergePeople(ctx, keeper, first, "owner");
	await mergePeople(ctx, keeper, other, "owner");
	await send();
	await undoMergePeople(ctx, other, "owner");
	await undoMergePeople(ctx, first, "owner");
	await erase(first);
	const one = await saved();
	expect(one.organizations.google).toEqual([{ name: "North", title: "Buyer" }]);
	expect(one.organizations.redacted).toEqual({ 0: marker });
	expect(one.phoneNumbers.google).toEqual([mobile(own), {}, mobile(third)]);
	await erase(other);
	const both = await saved();
	expect(both.organizations).toEqual(one.organizations);
	expect(both.phoneNumbers).toEqual({
		...one.phoneNumbers,
		mine: [mobile(own)],
		contactIds: [one.phoneNumbers.contactIds[0]],
		google: [mobile(own), {}, {}],
		redacted: { 1: one.phoneNumbers.redacted[1], 2: marker },
		returned: [],
	});
	for (const secret of [second, third, dept]) expect(JSON.stringify(both)).not.toContain(secret);
	await sendUpdate(name, {
		phoneNumbers: [mobile(own)],
		organizations: [{ name: "North", title: "Buyer", department: "" }],
	});
});

async function declinedMove() {
	const data = await setup({ identities: [north()] });
	const { ctx, keeper, saved, name, control, edit } = data;
	const source = await add(person(meiching, { identities: [north(dept)] }));
	await mergePeople(ctx, keeper, source, "owner");
	expect(await send()).toMatchObject({ updated: 1 });
	await edit((e) => {
		for (const role of e.identities) role.isPrimary = false;
		e.identities.push(south());
	});
	const past = { name: "North", department: dept, title: "VP" };
	const current = { name: "South", department: "", title: "Director" };
	control.google.edit(name, { organizations: [past] });
	expect(await send()).toMatchObject({ conflicts: 1 });
	const payload = await decide("keep_google");
	expect(payload.google).toEqual({ organization: { entries: [], removed: [past] } });
	expect(payload.mine).toEqual({
		organization: { entries: [], added: [{ name: "South", title: "Director" }] },
	});
	const declined = (await saved()).organizations;
	expect(declined).toMatchObject({
		mine: [current],
		google: [past],
		keptPastJob: true,
		carried: { 0: past },
	});
	await undoMergePeople(ctx, source, "owner");
	return { ...data, source, past, current, declined };
}

it("preserves a declined move when only the past employer's department came from the merge", async () => {
	const { source, saved, name, control, past, current, declined } = await declinedMove();
	await erase(source);
	const after = await saved();
	expect(after.organizations).toEqual({
		...declined,
		google: [{ name: "North", title: "VP" }],
		redacted: { 0: { ...marker, managed: false } },
		carried: { 0: current },
	});
	expect(JSON.stringify([after, await questions()])).not.toContain(dept);
	expect(await send()).toMatchObject({ conflicts: 0 });
	expect(control.google.contacts.get(name)?.organizations).toEqual([past]);
	expect((await saved()).organizations).toEqual(after.organizations);
});

it("withholds a whole past employer from a declined move even when Google rewrote its title", async () => {
	const { ctx, keeper, saved, name, control, edit } = await setup();
	const source = await add(person(meiching, { identities: [north(dept)] }));
	await mergePeople(ctx, keeper, source, "owner");
	expect(await send()).toMatchObject({ updated: 1 });
	await edit((e) => {
		for (const role of e.identities) role.isPrimary = false;
		e.identities.push(south());
	});
	// Google keeps only the employer name of the job that came with the merge.
	// A long title: a short one could also occur inside a random marker digest.
	const past = { name: "North", title: "Vice President" };
	const current = { name: "South", department: "", title: "Director" };
	control.google.edit(name, { organizations: [past] });
	expect(await send()).toMatchObject({ conflicts: 1 });
	await decide("keep_google");
	expect((await saved()).organizations).toMatchObject({
		mine: [current],
		google: [past],
		keptPastJob: true,
		carried: { 0: past },
	});
	await undoMergePeople(ctx, source, "owner");
	await erase(source);
	const after = (await saved()).organizations;
	expect(after).toMatchObject({ mine: [current], keptPastJob: true, carried: { 0: current } });
	expect(JSON.stringify([after, await questions()])).not.toMatch(
		/North|Vice President|Buyer|Private Dept/,
	);
	expect(await send()).toMatchObject({ conflicts: 0 });
	expect(control.google.contacts.get(name)?.organizations).toEqual([past]);
});

it("does not splice an unrelated agreement when removing a carried number Google restored", async () => {
	const { control, edit, name, saved } = await setup({ contacts: phones(own, second) });
	const desk = { type: "Desk", value: second };
	await edit((e) => {
		const phone = e.contacts[1];
		expect.assert(phone);
		phone.label = "Home";
	});
	control.google.edit(name, { phoneNumbers: [desk] });
	expect(await send()).toMatchObject({ conflicts: 1 });
	const payload = await decide("keep_google");
	expect(payload.google).toEqual({ phones: { entries: [desk] } });
	const kept = (await saved()).phoneNumbers;
	expect(kept.google).toEqual([desk]);
	expect(kept.carried).toEqual({ 0: mobile(own) });
	await edit((e) => {
		e.contacts.shift();
	});
	control.google.edit(name, { phoneNumbers: [mobile(own), desk, mobile(third)] });
	await sendUpdate(name, { phoneNumbers: [desk, mobile(third)] });
	expect((await saved()).phoneNumbers).toEqual({
		...kept,
		contactIds: kept.contactIds.slice(1),
		mine: kept.mine.slice(1),
		carried: { 0: desk },
		written: expect.any(String),
	});
	expect(await receive()).toMatchObject({ changed: 1 });
	const open = (await questions()).filter((q) => q.status === "open");
	expect(open.map((q) => q.kind)).toEqual(["google_update"]);
	expect.assert(open[0]);
	const question = reviewPayload(open[0], "google_update");
	expect(question.mine).toEqual({ phones: { entries: [] } });
	expect(question.google).toEqual({ phones: { entries: [], added: [mobile(third)] } });
});

it.each(["TEXT_PLAIN", "TEXT_HTML", "empty"])(
	"shows the extra contact's single %s biography in the merge question",
	async (contentType) => {
		const { ctx, control } = fixture();
		const keeper = await add();
		const note = "Meet at the Taipei office.";
		const source = await add(person(meiching, { note }));
		await send();
		const { resource_name: name } = await link(source);
		const biography =
			contentType === "empty" ? { contentType: "TEXT_PLAIN" } : { value: note, contentType };
		const { person: remote } = control.google.edit(name, { biographies: [biography] });
		await mergePeople(ctx, keeper, source, "owner");
		const calls = requests();
		await send();
		const open = (await questions()).filter((q) => q.status === "open");
		expect(open.map((q) => q.kind)).toEqual(["google_merged"]);
		expect.assert(open[0]);
		const payload = reviewPayload(open[0], "google_merged");
		expect(payload).toEqual({
			contributors: [keeper, source].sort(),
			mergedId: source,
			mergedName: meiching.latin,
			linkedResourceName: name,
			resourceName: name,
			etag: remote.etag,
			hash: expect.any(String),
			deferred: false,
			google: {
				name: { entries: [{ givenName: "Meiching", familyName: "Lin" }] },
				notes: contentType === "TEXT_HTML" ? { entries: [biography] } : (biography.value ?? ""),
			},
		});
		await answerReviewItem(
			ctx,
			open[0].id,
			{ action: "google_merged", decision: "keep", hash: payload.hash },
			"owner",
		);
		expect(calls()).toEqual([...read, `POST ${update}`, "POST /token", "GET /v1/people:batchGet"]);
		expect(control.google.contacts.get(name)).toEqual(remote);
	},
);

it("undo leaves no returned slots for a merged address already removed in Google", async () => {
	const { ctx, keeper, control, name, saved } = await setup();
	const address = "台北市信義區範例路8號";
	const source = await add(person(meiching, { contacts: [contact("address", address)] }));
	await mergePeople(ctx, keeper, source, "owner");
	await send();
	const merged = (await saved()).addresses;
	expect(merged.google).toEqual([
		{ type: expect.any(String), streetAddress: address, formattedValue: address },
	]);
	control.google.edit(name, { addresses: [] });
	expect(await receive()).toMatchObject({ changed: 1 });
	const row = (await questions()).find((q) => q.kind === "google_update" && q.status === "open");
	expect.assert(row);
	const { hash, etag, received } = reviewPayload(row, "google_update");
	expect(received).toEqual({
		before: { addresses: { entries: [], removed: merged.google } },
		after: { addresses: { entries: [] } },
		manual: ["addresses"],
		destinations: [],
		updateTime: expect.any(String),
	});
	await answerReviewItem(
		ctx,
		row.id,
		{ action: "google_update", decision: "take_google", hash, etag },
		"owner",
	);
	const taken = (await saved()).addresses;
	expect(taken).toEqual({
		...merged,
		google: [],
		resend: [],
		written: expect.any(String),
		updateTime: expect.any(String),
	});
	await undoMergePeople(ctx, source, "owner");
	expect((await saved()).addresses).toEqual(taken);
	await erase(source);
	expect((await saved()).addresses).toEqual({ ...taken, mine: [], contactIds: [], redacted: {} });
	expect(JSON.stringify([await saved(), await questions()])).not.toContain(address);
});

it("recognizes the old single-salt digest list after another deletion and removes only its managed numbers", async () => {
	const { ctx, keeper, name, saved, restore, edit } = await setup();
	const source = await add(person(meiching, { contacts: phones(second, third) }));
	const other = await add(person(evan));
	await mergePeople(ctx, keeper, source, "owner");
	await mergePeople(ctx, keeper, other, "owner");
	await send();
	await undoMergePeople(ctx, other, "owner");
	await undoMergePeople(ctx, source, "owner");
	await erase(source);
	const old = await saved();
	const markers = old.phoneNumbers.redacted;
	expect(markers).toEqual({ 0: marker, 1: marker });
	expect(markers[0].salt).toBe(markers[1].salt);
	// W10.10 stored one salt for the entire list, without raw rows or identity digests.
	old.phoneNumbers = {
		salt: markers[0].salt,
		redacted: [markers[0], markers[1]].map(({ digest, managed }) => ({ digest, managed })),
	};
	await restore(old);
	await erase(other);
	expect(await saved()).toEqual(old);
	expect(await receive()).toMatchObject({ changed: 0 });
	await edit((e) => {
		e.contacts.push(contact("mobile", own));
	});
	const calls = requests();
	expect(await send()).toMatchObject({ updated: 1, conflicts: 0, failed: 0 });
	expect(calls()).toEqual([...read, `POST ${update}`]);
	expect(fixture().control.google.contacts.get(name)?.phoneNumbers).toEqual([mobile(own)]);
	expect((await saved()).phoneNumbers).toEqual({
		mine: [mobile(own)],
		google: [mobile(own)],
		language: "zh-TW",
		contactIds: [expect.any(String)],
		written: expect.any(String),
		updateTime: expect.any(String),
	});
	expect(await questions()).toEqual([]);
});

it("drops an unreadable returned agreement only when its remaining IDs identify the erased owner", async () => {
	const { ctx, keeper, saved, restore } = await setup({
		contacts: [contact("email", "david@example.test"), ...phones(own)],
	});
	const source = await add(person(meiching, { contacts: phones(second) }));
	await mergePeople(ctx, keeper, source, "owner");
	await send();
	await undoMergePeople(ctx, source, "owner");
	const old = await saved();
	// An incomplete pre-index restore can lose the rows while retaining the local IDs.
	delete old.erased;
	delete old.phoneNumbers.mine;
	delete old.phoneNumbers.google;
	delete old.emailAddresses.updateTime;
	const { phoneNumbers, ...kept } = old;
	expect(phoneNumbers.returned).toEqual([1]);
	await restore(old);
	await erase(source);
	expect(await saved()).toEqual(kept);
	expect(JSON.stringify(await saved())).not.toContain(phoneNumbers.contactIds[1]);
});

it("rebinds a hand-entered number even when the old returned agreement has no language", async () => {
	const { source, saved, restore, edit, ctx, keeper, name, control, merged } = await mergedPhones();
	const old = await saved();
	delete old.phoneNumbers.language;
	await restore(old);
	await edit((e) => {
		e.contacts.push(contact("mobile", second));
	});
	const ids = (await getPerson(ctx.db, keeper)).contacts.map((c) => c.id);
	expect(ids[1]).not.toBe(merged.contactIds[1]);
	await erase(source);
	expect((await saved()).phoneNumbers).toEqual({
		...old.phoneNumbers,
		returned: [],
		contactIds: ids,
	});
	const work = { value: second, type: "Work" };
	control.google.edit(name, { phoneNumbers: [mobile(own), work] });
	expect(await receive()).toMatchObject({ changed: 1 });
	const row = (await questions()).find((q) => q.kind === "google_update" && q.status === "open");
	expect.assert(row);
	const payload = reviewPayload(row, "google_update");
	expect(payload.mine).toEqual({ phones: { entries: [mobile(second)] } });
	expect(payload.google).toEqual({ phones: { entries: [work] } });
	await answerReviewItem(
		ctx,
		row.id,
		{ action: "google_update", decision: "take_google", hash: payload.hash, etag: payload.etag },
		"owner",
	);
	expect((await getPerson(ctx.db, keeper)).contacts.map((c) => [c.id, c.label])).toEqual([
		[ids[0], ""],
		[ids[1], "Work"],
	]);
});

it("uses a v0.1.0 merge's moved IDs to withhold a number without contact IDs while keeping the keeper's agreed email", async () => {
	const { ctx, keeper, name, saved, restore } = await setup({
		contacts: [contact("email", "david@example.test")],
	});
	const original = await saved();
	const source = await add(person(meiching, { contacts: phones(second) }));
	await legacyMerge(keeper, source);
	await send();
	const old = await saved();
	delete old.phoneNumbers.contactIds;
	await restore(old);
	await undoMergePeople(ctx, source, "owner");
	await erase(source);
	const after = await saved();
	expect(after.emailAddresses).toEqual(original.emailAddresses);
	expect(after.phoneNumbers).toEqual({
		...old.phoneNumbers,
		mine: [],
		google: [{}],
		redacted: { 0: marker },
	});
	await sendUpdate(name, { phoneNumbers: [] });
	expect(JSON.stringify([await saved(), await questions()])).not.toContain(second);
});

async function legacyMerge(keeper: string, source: string) {
	const { ctx } = fixture();
	const { mergeId, ...record } = await mergePeople(ctx, keeper, source, "owner");
	delete record.originals;
	await ctx.db
		.updateTable("change_log")
		.set({ after_json: JSON.stringify(record) })
		.where("entity_type", "=", "merge")
		.where("group_id", "=", mergeId)
		.execute();
}

it("drops an unreadable biography containing a copied phrase unless the keeper owns it", async () => {
	const { ctx } = fixture();
	const note = "Schedule orchid delivery tomorrow morning";
	const keeper = await add(person(david, { note: "Office hours" }));
	const source = await add(person(meiching, { note }));
	const record = await mergePeople(ctx, keeper, source, "owner");
	await undoMergePeople(ctx, source, "owner");
	const detail = await getPerson(ctx.db, keeper);
	// A numeric update time makes the agreement unreadable, but its Google text survives.
	const raw = {
		biographies: {
			mine: [],
			google: [{ value: "Reminder: orchid delivery tomorrow" }],
			updateTime: 3,
		},
	};
	function clean(keeperNote: string) {
		const values = projectedValues(
			record.originals,
			transferred(record),
			record.mergeId,
			undefined,
			{
				...detail,
				note: keeperNote,
			},
		);
		return JSON.parse(eraseBaseline(ctx.masterKey, JSON.stringify(raw), values));
	}
	expect(clean(`Calendar reminder: ${note}`)).toEqual(raw);
	expect(clean(detail.note).biographies).toBeUndefined();
});

it("discards an unreadable biography when Send mine finishes after legacy undo and deletion", async () => {
	const { ctx, keeper, name, saved, control } = await setup({ note: "Meet in Taipei." });
	const secret = "Private clinic appointment.";
	const source = await add(person(meiching, { note: secret }));
	await legacyMerge(keeper, source);
	// Google echoes an extra malformed biography alongside the primary we replace.
	const extra = { value: 42 };
	control.google.edit(name, { biographies: [{ value: "Meet in Tainan." }, extra] });
	expect(await send()).toMatchObject({ conflicts: 1 });
	const { row, answer } = await conflict();
	const payload = reviewPayload(row, "google_conflict");
	const combined = { value: `Meet in Taipei.\n\n${secret}`, contentType: "TEXT_PLAIN" };
	expect(payload.mine).toEqual({ notes: combined.value });
	expect(payload.google).toEqual({ notes: "Meet in Tainan." });
	const calls = requests();
	control.enqueue({}, {}, {}, { hold: "request" });
	const done = expect(
		answerReviewItem(ctx, row.id, { ...answer, decision: "send_mine" }, "owner"),
	).rejects.toMatchObject({ code: "conflict" });
	const live = await duringHold(update, async () => {
		fixture().advance(46_000);
		await undoMergePeople(ctx, source, "owner");
		await erase(source);
		return saved();
	});
	await done;
	expect(calls()).toEqual([
		"POST /token",
		"GET /v1/people:batchGet",
		"GET /v1/contactGroups",
		`POST ${update}`,
	]);
	expect(control.google.contacts.get(name)?.biographies).toEqual([combined, extra]);
	expect(await saved()).toEqual({ ...live, biographies: undefined });
	expect(JSON.stringify([await questions(), await saved()])).not.toContain(secret);
	expect((await getPerson(ctx.db, keeper)).note).toBe("Meet in Taipei.");
});

// Restores preserve baseline_json as text. These older or incomplete snapshots
// still pass the field schema, even when a parallel list is shorter.
it("marks only the known moved slot when a restored phone ID list ends early", async () => {
	const { ctx, keeper, saved, restore, edit, name } = await setup({ contacts: phones(own) });
	const source = await add(person(meiching, { contacts: phones(second) }));
	await mergePeople(ctx, keeper, source, "owner");
	await edit((e) => {
		e.contacts.push(contact("mobile", third));
	});
	await send();
	const old = await saved();
	expect(old.phoneNumbers.mine).toEqual([own, second, third].map(mobile));
	old.phoneNumbers.contactIds.pop();
	await restore(old);
	await undoMergePeople(ctx, source, "owner");
	expect((await saved()).phoneNumbers).toEqual({ ...old.phoneNumbers, returned: [1] });
	await erase(source);
	expect((await saved()).phoneNumbers).toEqual({
		...old.phoneNumbers,
		returned: [],
		mine: [mobile(own), mobile(third)],
		google: [mobile(own), {}, mobile(third)],
		redacted: { 1: marker },
		contactIds: [old.phoneNumbers.contactIds[0]],
	});
	await sendUpdate(name, { phoneNumbers: [mobile(own), mobile(third)] });
});

it("leaves an unpaired returned Google slot alone when a different person is erased", async () => {
	const { keeper, ctx, saved, restore, edit, source, name } = await mergedPhones(true);
	const old = await saved();
	// The last Google row still exists, but the restored local list ends before it.
	old.phoneNumbers.mine.pop();
	old.phoneNumbers.contactIds.pop();
	await restore(old);
	await edit((e) => {
		e.contacts.push(contact("mobile", third));
	});
	await erase(source);
	expect((await saved()).phoneNumbers).toEqual({
		...old.phoneNumbers,
		returned: [2],
		mine: [mobile(own)],
		contactIds: [old.phoneNumbers.contactIds[0]],
		google: [mobile(own), {}, mobile(third)],
		redacted: { 1: marker },
	});
	expect((await getPerson(ctx.db, keeper)).contacts.map((c) => c.value)).toEqual([own, third]);
	expect(fixture().control.google.contacts.get(name)?.phoneNumbers).toEqual(
		[own, second, third].map(mobile),
	);
});

it("treats a missing restored note value as empty even when a legacy merge cannot identify its account lines", async () => {
	const note = "Meet in Taipei.";
	const { ctx, keeper, saved, restore, name, control } = await setup({ note });
	const source = await add(person(meiching, { contacts: [contact("wechat", "meiching_clinic")] }));
	await legacyMerge(keeper, source);
	await send();
	const written = (await saved()).biographies.written;
	await undoMergePeople(ctx, source, "owner");
	control.google.edit(name, {
		biographies: [{ value: "Meet on Monday.", contentType: "TEXT_PLAIN" }],
	});
	expect(await receive()).toMatchObject({ changed: 1 });
	const payload = await decide("take_google");
	expect(payload.received?.manual).toEqual(["notes"]);
	const old = await saved();
	expect(old.biographies.googleNoteWritten).toBe(written);
	// This older baseline predates per-write comparison markers.
	delete old.erased;
	delete old.biographies.google[0].value;
	await restore(old);
	await erase(source);
	expect(await saved()).toEqual(old);
	expect((await getPerson(ctx.db, keeper)).note).toBe(note);
	expect(JSON.stringify([await saved(), await questions()])).not.toContain("meiching_clinic");
});

it("keeps a declined move with an empty restored employer map and asks before adding the current job", async () => {
	const { source, saved, restore } = await declinedMove();
	const old = await saved();
	// Only the Google side and the decision survived in this snapshot.
	old.organizations.mine = [];
	old.organizations.carried = {};
	await restore(old);
	await erase(source);
	expect((await saved()).organizations).toEqual({
		...old.organizations,
		google: [{ name: "North", title: "VP" }],
		redacted: { 0: { ...marker, managed: false } },
	});
	expect(JSON.stringify([await saved(), await questions()])).not.toContain(dept);
	const calls = requests();
	expect(await send()).toMatchObject({ conflicts: 1, updated: 0 });
	expect(calls()).toEqual(read);
	const { row } = await conflict();
	const payload = reviewPayload(row, "google_conflict");
	expect(payload.mine).toEqual({
		organization: { entries: [], added: [{ name: "South", title: "Director" }] },
	});
	expect(payload.google).toEqual({ organization: { entries: [] } });
});

async function checkHistory(keeper: string, source: string, ...values: string[]) {
	const { baseline_json } = await link(keeper);
	const rows = await questions();
	// Only the private contributor lists can still name the source.
	const withoutList = (json: string) =>
		JSON.stringify({ ...JSON.parse(json), contributors: undefined });
	expect(withoutList(baseline_json)).not.toContain(source);
	expect(
		JSON.stringify(rows.map((row) => ({ ...row, payload_json: withoutList(row.payload_json) }))),
	).not.toContain(source);
	const reviews = JSON.stringify(rows);
	for (const value of [meiching.latin, ...values]) {
		expect(baseline_json).not.toContain(value);
		expect(reviews).not.toContain(value);
	}
}

const localJob = { name: "North", title: "Buyer", department: "Purchasing" };
const googleJob = { name: "North", title: "VP", department: dept };

async function reviewDepartment(rows: Fields[], decision: "take_google" | "keep_google") {
	const data = await setup({ identities: [north()] });
	const { ctx, keeper, edit, name, control, saved } = data;
	const source = await add(person(meiching, { identities: [north(dept)] }));
	await mergePeople(ctx, keeper, source, "owner");
	expect(await send()).toMatchObject({ updated: 1 });
	await edit((e) => {
		const role = e.identities[0];
		expect.assert(role);
		role.department.latin = localJob.department;
	});
	control.google.edit(name, { organizations: rows });
	expect(await receive()).toMatchObject({ changed: 1 });
	const payload = await decide(decision);
	expect(payload.received?.manual).toEqual(["organization"]);
	const before = (await saved()).organizations;
	expect(before.keptPastJob).toBeUndefined();
	expect(before.mine).toEqual([localJob]);
	await undoMergePeople(ctx, source, "owner");
	await erase(source);
	return { ...data, source, before };
}

it("withholds a filled department from a manual Take and resends the keeper's job without asking again", async () => {
	const { keeper, source, before, saved, name } = await reviewDepartment(
		[googleJob],
		"take_google",
	);
	expect(before.carried).toEqual({ 0: googleJob });
	expect(before.resend).toEqual([googleJob]);
	expect((await saved()).organizations).toEqual({
		...before,
		carriedWritten: undefined,
		carried: { 0: localJob },
		google: [{ name: "North", title: "VP" }],
		redacted: { 0: marker },
		resend: [],
	});
	await checkHistory(keeper, source, dept);
	await sendUpdate(name, { organizations: [localJob] });
	await checkHistory(keeper, source, dept);
});

it("forgets the carried department even when Take found the primary already gone in Google", async () => {
	const { keeper, source, before, saved, name } = await reviewDepartment([], "take_google");
	expect(before.carried).toEqual({ 0: { ...localJob, department: dept } });
	expect(before.resend).toEqual([]);
	expect((await saved()).organizations).toEqual({
		...before,
		carriedWritten: undefined,
		carried: { 0: localJob },
		redacted: {},
	});
	await checkHistory(keeper, source, dept);
	await sendUpdate(name, { organizations: [localJob] });
	await checkHistory(keeper, source, dept);
});

it("honors Keep Google's for the same employer without storing its copied department", async () => {
	const { keeper, source, before, saved, name, control } = await reviewDepartment(
		[googleJob],
		"keep_google",
	);
	expect(before.carried).toEqual({ 0: googleJob });
	expect(before.resend).toBeUndefined();
	const after = (await saved()).organizations;
	expect(after).toEqual({
		...before,
		carriedWritten: undefined,
		carried: { 0: localJob },
		google: [{ name: "North", title: "VP" }],
		redacted: { 0: { ...marker, managed: false } },
	});
	await checkHistory(keeper, source, dept);
	const calls = requests();
	expect(await send()).toMatchObject({ updated: 0, conflicts: 0, failed: 0 });
	expect(calls()).toEqual(read);
	expect(control.google.contacts.get(name)?.organizations).toEqual([googleJob]);
	expect((await saved()).organizations).toEqual(after);
	control.google.edit(name, { organizations: [googleJob] });
	expect(await receive()).toMatchObject({ changed: 0 });
	await checkHistory(keeper, source, dept);
});

it("withholds a moved employer from a manual Take even when only its name survived in Google", async () => {
	const { ctx, keeper, edit, name, control, saved } = await setup();
	const source = await add(person(meiching, { identities: [north(dept)] }));
	await mergePeople(ctx, keeper, source, "owner");
	expect(await send()).toMatchObject({ updated: 1 });
	await edit((e) => {
		for (const role of e.identities) role.isPrimary = false;
		e.identities.push(south());
	});
	const remote = { name: "North", title: "Vice President" };
	const current = { name: "South", department: "", title: "Director" };
	control.google.edit(name, { organizations: [remote] });
	expect(await receive()).toMatchObject({ changed: 1 });
	const payload = await decide("take_google");
	expect(payload.received?.manual).toEqual(["organization"]);
	const before = (await saved()).organizations;
	expect(before.keptPastJob).toBeUndefined();
	expect(before.carried).toEqual({ 0: { ...remote, department: "" } });
	await undoMergePeople(ctx, source, "owner");
	await erase(source);
	expect((await saved()).organizations).toEqual({
		...before,
		carriedWritten: undefined,
		mine: [current],
		carried: { 0: current },
		google: [{}],
		redacted: { 0: marker },
		resend: [],
	});
	await checkHistory(keeper, source, dept, "North", "Buyer", "Vice President");
	await sendUpdate(name, { organizations: [current] });
	await checkHistory(keeper, source, dept, "North", "Buyer", "Vice President");
});

it("withholds a transferred title from a relabel-only Take without losing the new primary", async () => {
	const { ctx, keeper, edit, name, control, saved } = await setup({
		identities: [identity({ latin: "North" }, [], { isPrimary: true })],
	});
	const source = await add(person(meiching, { identities: [north()] }));
	await mergePeople(ctx, keeper, source, "owner");
	expect(await send()).toMatchObject({ updated: 1 });
	await edit((e) => {
		for (const role of e.identities) role.isPrimary = false;
		e.identities.push(south());
	});
	const agreed = { name: "North", title: "Buyer", department: "" };
	const current = { name: "South", department: "", title: "Director" };
	const remote = { ...agreed, type: "work" };
	control.google.edit(name, { organizations: [remote] });
	expect(await receive()).toMatchObject({ changed: 1 });
	const payload = await decide("take_google");
	expect(payload.received?.after).toEqual({
		organization: { entries: [{ name: "North", type: "work" }] },
	});
	const before = (await saved()).organizations;
	expect(before.keptPastJob).toBeUndefined();
	expect(before.carried).toEqual({ 0: agreed });
	await undoMergePeople(ctx, source, "owner");
	await erase(source);
	expect((await saved()).organizations).toEqual({
		...before,
		carriedWritten: undefined,
		mine: [current],
		carried: { 0: current },
		google: [{ name: "North", department: "" }],
		redacted: { 0: marker },
		resend: [],
	});
	await checkHistory(keeper, source, "Buyer");
	await sendUpdate(name, {
		organizations: [current, remote],
		biographies: [
			{ value: "主要身份: South\n  職稱: Director\n其他身份: North", contentType: "TEXT_PLAIN" },
		],
	});
	await checkHistory(keeper, source, "Buyer");
});

it.each(["Davy", ""])(
	"replaces only the merged nickname after taking a second nickname with local value '%s'",
	async (nickname) => {
		const { ctx, keeper, edit, name, control, saved } = await setup();
		const merged = { value: "Mei-Lin" };
		const extra = { value: "DW" };
		const source = await add(person(meiching, { nickname: merged.value }));
		await mergePeople(ctx, keeper, source, "owner");
		expect(await send()).toMatchObject({ updated: 1 });
		await edit((e) => {
			e.nickname = nickname;
		});
		control.google.edit(name, { nicknames: [merged, extra] });
		expect(await receive()).toMatchObject({ changed: 1 });
		const payload = await decide("take_google");
		expect(payload.received?.after).toEqual({ nickname: { entries: [], added: [extra] } });
		const mine = nickname ? [{ value: nickname }] : [];
		const before = (await saved()).nicknames;
		expect(before).toMatchObject({ mine, carried: { 0: merged }, resend: [merged] });
		await undoMergePeople(ctx, source, "owner");
		await erase(source);
		expect((await saved()).nicknames).toEqual({
			...before,
			carriedWritten: undefined,
			carried: nickname ? { 0: mine[0] } : undefined,
			google: [{}, extra],
			redacted: { 0: marker },
			resend: [],
		});
		await checkHistory(keeper, source, merged.value);
		await sendUpdate(name, { nicknames: [...mine, extra] });
		await checkHistory(keeper, source, merged.value);
	},
);

it.each(["current", "v0.1.0"])(
	"keeps the agreed phone label by ID after a %s merge",
	async (version) => {
		const { ctx, keeper, edit, name, control, saved } = await setup({ contacts: phones(own) });
		const desk = { value: own, type: "Desk" };
		await edit((e) => {
			const phone = e.contacts[0];
			expect.assert(phone);
			phone.label = "Home";
		});
		control.google.edit(name, { phoneNumbers: [desk] });
		expect(await send()).toMatchObject({ conflicts: 1 });
		await decide("keep_google");
		const source = await add(person(meiching, { contacts: phones(second) }));
		if (version === "v0.1.0") await legacyMerge(keeper, source);
		else await mergePeople(ctx, keeper, source, "owner");
		expect(await send()).toMatchObject({ updated: 1 });
		await undoMergePeople(ctx, source, "owner");
		await erase(source);
		const after = (await saved()).phoneNumbers;
		expect(after.mine).toEqual([{ type: "Home", value: own }]);
		expect(after.carried).toEqual({ 0: desk });
		await checkHistory(keeper, source, second);
		await sendUpdate(name, { phoneNumbers: [desk] });
		await checkHistory(keeper, source, second);
	},
);

it("withholds the merged department when a manual Take comes after undo", async () => {
	const { keeper, ctx, name, control, saved } = await setup({ identities: [north()] });
	const source = await add(person(meiching, { identities: [north(dept)] }));
	await legacyMerge(keeper, source);
	expect(await send()).toMatchObject({ updated: 1 });
	const merged = (await saved()).organizations;
	await undoMergePeople(ctx, source, "owner");
	control.google.edit(name, { organizations: [googleJob] });
	expect(await receive()).toMatchObject({ changed: 1 });
	const payload = await decide("take_google");
	expect(payload.received?.manual).toEqual(["organization"]);
	const before = (await saved()).organizations;
	expect(before.carriedWritten).toBe(merged.written);
	const current = { ...localJob, department: "" };
	expect(before).toMatchObject({ mine: [current], carried: { 0: googleJob }, resend: [googleJob] });
	await erase(source);
	await checkHistory(keeper, source, dept);
	await sendUpdate(name, { organizations: [current] });
	await checkHistory(keeper, source, dept);
});

it("keeps the reviewed primary title when only a second Google job came from the merge", async () => {
	const { ctx, keeper, edit, name, control, saved } = await setup();
	const source = await add(person(meiching, { identities: [north(dept)] }));
	await mergePeople(ctx, keeper, source, "owner");
	expect(await send()).toMatchObject({ updated: 1 });
	// A Google-only detail keeps North alongside the new primary on a move.
	const other = { name: "North", title: "Buyer", department: dept, type: "work" };
	control.google.edit(name, { organizations: [other] });
	await edit((e) => {
		for (const role of e.identities) role.isPrimary = false;
		e.identities.push(south());
	});
	const local = { name: "South", title: "Director", department: "" };
	expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
	expect(control.google.contacts.get(name)?.organizations).toEqual([local, other]);
	const reviewed = { ...local, title: "Operations Manager" };
	control.google.edit(name, { organizations: [reviewed, other] });
	expect(await receive()).toMatchObject({ changed: 1 });
	const row = (await questions()).find((q) => q.kind === "google_update" && q.status === "open");
	expect.assert(row);
	const { hash, etag, received } = reviewPayload(row, "google_update");
	expect(received?.manual).toEqual(["organization"]);
	await answerReviewItem(
		ctx,
		row.id,
		{ action: "google_update", decision: "take_google", hash, etag },
		"owner",
	);
	const before = (await saved()).organizations;
	await undoMergePeople(ctx, source, "owner");
	await erase(source);
	expect((await saved()).organizations).toEqual({
		...before,
		mine: [local],
		carried: { 0: reviewed },
		resend: [reviewed],
		google: [reviewed, {}],
		redacted: { 1: { ...marker, managed: false } },
	});
	await checkHistory(keeper, source, dept, "North", "Buyer");
	await sendUpdate(name, { organizations: [local, other], biographies: [] });
	await checkHistory(keeper, source, dept, "North", "Buyer");
});

it("preserves a department reviewed before a later merge filled the same value", async () => {
	const { keeper, ctx, name, control, saved } = await setup({ identities: [north()] });
	control.google.edit(name, { organizations: [googleJob] });
	expect(await receive()).toMatchObject({ changed: 1 });
	const row = (await questions()).find((q) => q.kind === "google_update" && q.status === "open");
	expect.assert(row);
	const { hash, etag } = reviewPayload(row, "google_update");
	await answerReviewItem(
		ctx,
		row.id,
		{ action: "google_update", decision: "take_google", hash, etag },
		"owner",
	);
	const before = (await saved()).organizations;
	expect(before.carried).toEqual({ 0: googleJob });
	const source = await add(person(meiching, { identities: [north(dept)] }));
	await mergePeople(ctx, keeper, source, "owner");
	await undoMergePeople(ctx, source, "owner");
	await erase(source);
	expect((await saved()).organizations).toEqual(before);
	expect(await questions()).toContainEqual({
		...row,
		status: "resolved",
		resolution_json: expect.any(String),
		resolved_at: expect.any(String),
	});
	await sendUpdate(name, { organizations: [{ ...localJob, department: "" }] });
});

it("preserves a keeper's Keep mine review when a separate role moved from the same employer", async () => {
	const { keeper, ctx, name, control, edit, saved } = await setup({
		identities: [north("Purchasing")],
	});
	const source = await add(person(meiching, { identities: [north(dept)] }));
	const move = await mergePeople(ctx, keeper, source, "owner");
	expect(move.identities).toHaveLength(1);
	await edit((e) => {
		const role = e.identities.find((r) => r.isPrimary);
		expect.assert(role);
		role.department.latin = "Procurement";
	});
	expect(await send()).toMatchObject({ updated: 1 });
	const current = { ...localJob, department: "Procurement" };
	control.google.edit(name, { organizations: [{ ...current, title: "Manager" }] });
	expect(await receive()).toMatchObject({ changed: 1 });
	const row = (await questions()).find((q) => q.kind === "google_update" && q.status === "open");
	expect.assert(row);
	const { hash, etag, received } = reviewPayload(row, "google_update");
	expect(received?.after).toEqual({
		organization: { entries: [{ name: "North", title: "Manager" }] },
	});
	await answerReviewItem(
		ctx,
		row.id,
		{ action: "google_update", decision: "keep_mine", hash, etag },
		"owner",
	);
	expect(control.google.contacts.get(name)?.organizations).toEqual([current]);
	const resolved = (await questions()).find((q) => q.id === row.id);
	await undoMergePeople(ctx, source, "owner");
	await erase(source);
	expect(await questions()).toContainEqual(resolved);
	expect((await saved()).organizations.carried).toEqual({ 0: current });
	await checkHistory(keeper, source, dept);
	await sendUpdate(name, { biographies: [] });
	await checkHistory(keeper, source, dept);
});

const extraJob = { name: "Other Company", title: "Partner" };

it("keeps the past job unmanaged when taking another job leaves a local promotion pending", async () => {
	const { ctx, keeper, saved, name, control, edit } = await setup({ identities: [north()] });
	const source = await add(person(meiching, { identities: [north(dept)] }));
	await mergePeople(ctx, keeper, source, "owner");
	expect(await send()).toMatchObject({ updated: 1 });
	await edit((e) => {
		for (const role of e.identities) role.isPrimary = false;
		e.identities.push(south());
	});
	const past = { ...googleJob, title: "Vice President" };
	control.google.edit(name, { organizations: [past] });
	expect(await send()).toMatchObject({ conflicts: 1 });
	await decide("keep_google");
	const current = { name: "South", title: "Director", department: "" };
	const promoted = { ...current, title: "Managing Director" };
	await edit((e) => {
		const title = e.identities.find((role) => role.isPrimary)?.titles[0];
		expect.assert(title);
		title.title.latin = promoted.title;
	});
	control.google.edit(name, { organizations: [past, extraJob] });
	expect(await receive()).toMatchObject({ changed: 1 });
	const payload = await decide("take_google");
	expect(payload.received?.after).toEqual({ organization: { entries: [], added: [extraJob] } });
	const taken = (await saved()).organizations;
	expect(taken).toMatchObject({ keptPastJob: true, carried: { 0: past }, resend: [current] });
	await undoMergePeople(ctx, source, "owner");
	await erase(source);
	const after = (await saved()).organizations;
	expect(after).toEqual({
		...taken,
		mine: [promoted],
		carried: { 0: promoted },
		google: [{ name: past.name, title: past.title }, extraJob],
		redacted: { 0: { ...marker, managed: false } },
	});
	await checkHistory(keeper, source, dept);
	const calls = requests();
	expect(await send()).toMatchObject({ updated: 0, conflicts: 1, failed: 0 });
	expect(calls()).toEqual(read);
	const { row } = await conflict();
	const proposal = reviewPayload(row, "google_conflict");
	expect(proposal.mine).toEqual({
		organization: { entries: [], added: [{ name: promoted.name, title: promoted.title }] },
	});
	expect(proposal.google).toEqual({ organization: { entries: [] } });
	expect(control.google.contacts.get(name)?.organizations).toEqual([past, extraJob]);
	expect((await saved()).organizations).toEqual(after);
	await checkHistory(keeper, source, dept);
});

it.each([false, true])(
	"clears the kept job's copied department after a post-undo Take (past job removed in Google %s)",
	async (removed) => {
		const { keeper, source, name, control, saved, current, past } = await declinedMove();
		const jobs = removed ? [] : [past, extraJob];
		control.google.edit(name, { organizations: jobs });
		expect(await receive()).toMatchObject({ changed: 1 });
		const payload = await decide("take_google");
		expect(payload.received?.before).toEqual({
			organization: { entries: [], ...(removed && { removed: [past] }) },
		});
		const taken = (await saved()).organizations;
		expect(taken).toMatchObject({ keptPastJob: true, google: jobs, carried: { 0: past } });
		await erase(source);
		const after = (await saved()).organizations;
		expect(after).toEqual({
			...taken,
			mine: [current],
			carried: { 0: current },
			google: removed ? [] : [{ name: past.name, title: past.title }, extraJob],
			redacted: removed ? {} : { 0: { ...marker, managed: false } },
		});
		await checkHistory(keeper, source, dept);
		await sendUpdate(name, {
			organizations: jobs,
			biographies: [
				{
					value: "主要身份: South\n  職稱: Director\n其他身份: North\n  職稱: Buyer",
					contentType: "TEXT_PLAIN",
				},
			],
		});
		expect((await saved()).organizations).toEqual(after);
		await checkHistory(keeper, source, dept);
	},
);

async function takeUpdate() {
	const open = (await questions()).filter((q) => q.status === "open");
	expect(open.map((q) => q.kind)).toEqual(["google_update"]);
	const [row] = open;
	expect.assert(row);
	const { hash, etag, received } = reviewPayload(row, "google_update");
	await answerReviewItem(
		fixture().ctx,
		row.id,
		{ action: "google_update", decision: "take_google", hash, etag },
		"owner",
	);
	return received;
}

it("reviews a new Google phone as an update while the merged department awaits removal", async () => {
	const { keeper, source, before, saved, name, control } = await reviewDepartment(
		[googleJob],
		"take_google",
	);
	const after = (await saved()).organizations;
	expect(after).toEqual({
		...before,
		carriedWritten: undefined,
		mine: [localJob],
		carried: { 0: localJob },
		google: [{ name: googleJob.name, title: googleJob.title }],
		redacted: { 0: marker },
		resend: [],
	});
	await checkHistory(keeper, source, dept);
	const time = control.google.edit(name, { phoneNumbers: [mobile(own)] }).person.metadata.sources[0]
		?.updateTime;
	expect(await receive()).toMatchObject({ changed: 1 });
	expect(await takeUpdate()).toEqual({
		before: { phones: { entries: [] } },
		after: { phones: { entries: [], added: [mobile(own)] } },
		manual: [],
		destinations: [{ value: own, role: null }],
		updateTime: time,
	});
	expect((await saved()).organizations).toEqual(after);
	await sendUpdate(name, { organizations: [localJob], phoneNumbers: [mobile(own)] });
	await checkHistory(keeper, source, dept);
});

it("clears the merged department after taking two successive Google titles following undo", async () => {
	const { keeper, ctx, name, control, saved } = await setup({ identities: [north()] });
	const source = await add(person(meiching, { identities: [north(dept)] }));
	await mergePeople(ctx, keeper, source, "owner");
	expect(await send()).toMatchObject({ updated: 1 });
	const merged = (await saved()).organizations;
	await undoMergePeople(ctx, source, "owner");
	const first = { ...googleJob, title: "Vice President" };
	const secondTitle = { ...first, title: "Executive Director" };
	control.google.edit(name, { organizations: [first] });
	expect(await receive()).toMatchObject({ changed: 1 });
	expect((await decide("take_google")).received?.manual).toEqual(["organization"]);
	const time = control.google.edit(name, { organizations: [secondTitle] }).person.metadata
		.sources[0]?.updateTime;
	expect(await receive()).toMatchObject({ changed: 1 });
	const reviewed = { name: secondTitle.name, title: secondTitle.title };
	expect(await takeUpdate()).toEqual({
		before: { organization: { entries: [{ name: first.name, title: first.title }] } },
		after: { organization: { entries: [reviewed] } },
		manual: ["organization"],
		destinations: [],
		updateTime: time,
	});
	const taken = (await saved()).organizations;
	expect(taken).toMatchObject({ carried: { 0: secondTitle }, resend: [secondTitle] });
	await erase(source);
	const current = { ...localJob, department: "" };
	expect((await saved()).organizations).toEqual({
		...merged,
		written: taken.written,
		updateTime: time,
		mine: [current],
		carried: { 0: current },
		google: [reviewed],
		redacted: { 0: marker },
		resend: [],
	});
	expect(taken.carriedWritten).toBe(merged.written);
	await checkHistory(keeper, source, dept);
	await sendUpdate(name, { organizations: [current] });
	await checkHistory(keeper, source, dept);
});

it("keeps a past job kept before the merge when Google already had the merged department", async () => {
	const { ctx, keeper, saved, name, control, edit } = await setup({ identities: [north()] });
	await edit((e) => {
		for (const role of e.identities) role.isPrimary = false;
		e.identities.push(south());
	});
	// The owner typed this department in Google before the merge.
	const past = { name: "North", department: dept, title: "VP" };
	control.google.edit(name, { organizations: [past] });
	expect(await send()).toMatchObject({ conflicts: 1 });
	await decide("keep_google");
	const declined = (await saved()).organizations;
	expect(declined).toMatchObject({ keptPastJob: true, carried: { 0: past }, google: [past] });
	const source = await add(person(meiching, { identities: [north(dept)] }));
	await mergePeople(ctx, keeper, source, "owner");
	expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
	expect((await saved()).organizations).toEqual(declined);
	await undoMergePeople(ctx, source, "owner");
	await erase(source);
	expect((await saved()).organizations).toEqual(declined);
	expect(await send()).toMatchObject({ conflicts: 0, failed: 0 });
	expect((await saved()).organizations).toEqual(declined);
	expect(control.google.contacts.get(name)?.organizations).toEqual([past]);
});

it("keeps a past job declined during a merge that brought no job", async () => {
	const { ctx, keeper, saved, name, control, edit } = await setup({ identities: [north()] });
	const source = await add(person(meiching, { contacts: phones(second) }));
	await mergePeople(ctx, keeper, source, "owner");
	expect(await send()).toMatchObject({ updated: 1 });
	await edit((e) => {
		for (const role of e.identities) role.isPrimary = false;
		e.identities.push(south());
	});
	const past = { name: "North", department: "", title: "VP" };
	control.google.edit(name, { organizations: [past] });
	expect(await send()).toMatchObject({ conflicts: 1 });
	await decide("keep_google");
	const declined = (await saved()).organizations;
	expect(declined).toMatchObject({ keptPastJob: true, carried: { 0: past } });
	await undoMergePeople(ctx, source, "owner");
	await erase(source);
	expect((await saved()).organizations).toEqual(declined);
	expect(await send()).toMatchObject({ conflicts: 0, failed: 0 });
	expect((await saved()).organizations).toEqual(declined);
	expect(control.google.contacts.get(name)?.organizations).toEqual([past]);
});

it("removes a question asked after a post-undo Take when it shows the kept job's copied department", async () => {
	const { keeper, source, name, control, saved, past } = await declinedMove();
	control.google.edit(name, { organizations: [past, extraJob] });
	expect(await receive()).toMatchObject({ changed: 1 });
	await decide("take_google");
	expect((await saved()).organizations).toMatchObject({ keptPastJob: true, carried: { 0: past } });
	const edited = { ...past, title: "Senior VP" };
	control.google.edit(name, { organizations: [edited, extraJob] });
	expect(await receive()).toMatchObject({ changed: 1 });
	const { row } = await conflict();
	expect(reviewPayload(row, "google_conflict").received).toMatchObject({
		before: { organization: { entries: [], removed: [past] } },
		after: { organization: { entries: [], added: [edited] } },
	});
	await erase(source);
	expect((await questions()).filter((q) => q.status === "open")).toEqual([]);
	await checkHistory(keeper, source, dept);
});

it("keeps a job Google added after undo when it only shares the deleted contact's employer", async () => {
	const { ctx, keeper, saved, name, control, edit } = await setup({ identities: [north()] });
	const lab = identity({ latin: "Acme Labs" }, [{ latin: "Engineer" }]);
	const source = await add(person(meiching, { identities: [north(dept), lab] }));
	await mergePeople(ctx, keeper, source, "owner");
	expect(await send()).toMatchObject({ updated: 1 });
	await edit((e) => {
		for (const role of e.identities) role.isPrimary = false;
		e.identities.push(south());
	});
	const past = { name: "North", department: dept, title: "VP" };
	control.google.edit(name, { organizations: [past] });
	expect(await send()).toMatchObject({ conflicts: 1 });
	await decide("keep_google");
	await undoMergePeople(ctx, source, "owner");
	// The owner adds this job in Google after the undo.
	const advisor = { name: "Acme Labs", title: "Advisor" };
	control.google.edit(name, { organizations: [past, advisor] });
	expect(await receive()).toMatchObject({ changed: 1 });
	await decide("take_google");
	expect((await saved()).organizations).toMatchObject({ google: [past, advisor] });
	await erase(source);
	expect((await saved()).organizations).toMatchObject({
		google: [{ name: past.name, title: past.title }, advisor],
		redacted: { 0: { ...marker, managed: false } },
	});
	await checkHistory(keeper, source, dept);
});

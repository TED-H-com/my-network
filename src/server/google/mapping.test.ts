import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { contact, person, role } from "../../../test/helpers/person-detail.ts";
import { googleConflictSchema } from "../../shared/google.ts";
import { reviewPayload, toReviewItem, withoutContributors } from "../domain/review.ts";
import { stamp } from "./contributors.ts";
import type { Fields } from "./fields.ts";
import { incomingPlan, sendReviewData } from "./incoming.ts";
import { ManagedGroups } from "./labels.ts";
import {
	baseline,
	compare,
	copyBaseline,
	googlePerson,
	linkIdentity,
	projection,
	readBaseline,
	reclaimReturned,
	returnedContacts,
	reviewData,
} from "./mapping.ts";
import type { Remote } from "./people.ts";
import { affected, resetBaseline } from "./reset.ts";

const groups = new ManagedGroups([]);
const david = googlePerson(person(), "en");
function remote(fields: Fields): Remote {
	return {
		resourceName: "people/c1",
		etag: "v1",
		source: { type: "CONTACT", id: "c1", etag: "v1" },
		updateTime: null,
		fields: { ...projection(david, groups), ...fields },
	};
}

it("rebuilds a non-object baseline and keeps the positions of incomplete Google entries", () => {
	const current = remote({ phoneNumbers: [null, { value: "0912345678" }] });
	const saved = baseline(david, current, groups, "null");
	expect(JSON.parse(saved).phoneNumbers).toEqual({
		mine: [],
		google: [{}, { value: "0912345678" }],
		contactIds: [],
		written: expect.any(String),
		language: "en",
		updateTime: null,
	});
	expect(compare(david, current, groups, saved, "TW").changed).toEqual([]);
});

it("asks before restoring My Contacts when the saved membership has no resource", () => {
	const current = remote({ memberships: [] });
	const previous = JSON.stringify({
		memberships: {
			mine: projection(david, groups).memberships,
			google: [{}],
			tagIds: [],
			updateTime: null,
		},
	});
	const plan = compare(david, current, groups, previous, "TW");
	expect(plan.conflicts).toEqual(["memberships"]);
	expect(plan.writes.get("memberships")).toEqual([
		{ contactGroupMembership: { contactGroupResourceName: "contactGroups/myContacts" } },
	]);
});

it("does not trust an unchanged nickname without its agreed value", () => {
	const mapped = googlePerson(person({ nickname: "Dave" }), "en");
	const nicknames = [{ value: "大明" }];
	const previous = JSON.stringify({
		nicknames: { mine: mapped.fields.nicknames, google: nicknames, updateTime: null },
	});
	const plan = compare(mapped, remote({ nicknames }), groups, previous, "TW");
	expect(plan.conflicts).toEqual(["nicknames"]);
	expect(plan.writes.get("nicknames")).toEqual([{ value: "Dave" }, ...nicknames]);
});

it("drops imported types on Take for replaced IDs, local corrections and Google relabels", () => {
	const contacts = ["one", "two", "three", "four"].map((id) =>
		contact("email", `${id}@example.test`, { id, identityId: null, label: "Work" }),
	);
	const before = googlePerson(person({ contacts }), "en");
	const emails = contacts.map(({ value }) => ({ value, type: "work" }));
	// The last row has no imported type to preserve.
	const previous = baseline(before, remote({ emailAddresses: emails }), groups, undefined, [
		{
			key: "emailAddresses",
			carried: Object.fromEntries(emails.slice(0, 3).entries()),
			sharedWorkIds: ["one", "two", "three"],
		},
	]);
	const mapped = googlePerson(
		person({
			contacts: contacts.map((row) => {
				if (row.id === "one") return { ...row, id: "new" };
				if (row.id === "two") return { ...row, label: "Studio" };
				return row;
			}),
		}),
		"en",
	);
	// Google's new spelling already matches the third local label.
	const current = remote({
		emailAddresses: emails.map((row, i) => (i === 2 ? { ...row, type: "Work" } : row)),
	});
	const incoming = incomingPlan(mapped, current, groups, previous, "US");
	expect(incoming.payload.received).toMatchObject({
		manual: [],
		after: { emails: { entries: [{ value: "three@example.test", type: "Work" }] } },
	});
	const saved = readBaseline(baseline(mapped, current, groups, previous, incoming.changes));
	expect(saved.emailAddresses).toMatchObject({
		contactIds: ["new", "two", "three", "four"],
		mine: mapped.fields.emailAddresses,
	});
	expect(saved.emailAddresses).not.toHaveProperty("carried");
	expect(saved.emailAddresses).not.toHaveProperty("sharedWorkIds");
});

const email = { value: "david@example.com", type: "Work" };
it.each([
	{ side: "local", mine: { value: email.value }, google: { ...email, type: "Home" } },
	{ side: "Google", mine: email, google: { ...email, type: 1 } },
])("asks before relabeling mail with a damaged $side baseline", ({ mine, google }) => {
	const mapped = googlePerson(person({ contacts: [contact("email", email.value)] }), "en");
	const current = remote({ emailAddresses: [{ ...email, type: "Home" }] });
	const previous = JSON.stringify({
		emailAddresses: { mine: [mine], google: [google], updateTime: null },
	});
	const plan = compare(mapped, current, groups, previous, "TW");
	expect(plan.conflicts).toEqual(["emailAddresses"]);
	expect(plan.writes.get("emailAddresses")).toEqual([email]);
});

it("shows just the disputed title on a nameless role and retains Google's dates and details", () => {
	const mapped = googlePerson(person({ identities: [role({ organization: null })] }), "en");
	const [mine] = mapped.fields.organizations;
	if (!mine) throw new Error("Expected a role");
	const extra = {
		current: true,
		startDate: { year: 2024, month: 5 },
		endDate: "2026",
		location: "Taipei",
	};
	const current = remote({ organizations: [{ ...mine, ...extra, title: "Director" }] });
	const plan = compare(mapped, current, groups, "{}", "TW");
	expect(plan.writes.get("organizations")).toEqual([{ ...mine, ...extra }]);
	const review = googleConflictSchema.parse(reviewData(mapped, current, groups, plan));
	expect(review.mine.organization).toEqual({ entries: [{ title: mine.title }] });
	expect(review.google.organization).toEqual({ entries: [{ title: "Director" }] });
});

it("shows extra details on a disputed removal without Google's metadata", () => {
	const before = googlePerson(person({ contacts: [contact("email", email.value)] }), "en");
	const previous = baseline(before, remote({ emailAddresses: [email] }), groups);
	const removed = {
		...email,
		type: "Home",
		metadata: { primary: true },
		verified: false,
		rank: 2,
		aliases: [{ name: "Dave", type: "Home" }, "大明"],
	};
	const current = remote({ emailAddresses: [removed] });
	const plan = compare(david, current, groups, previous, "TW");
	const review = googleConflictSchema.parse(reviewData(david, current, groups, plan));
	expect(review.google.emails).toEqual({
		entries: [],
		removed: [
			{ value: email.value, type: "Home", verified: false, rank: 2, aliases: "Dave / Home, 大明" },
		],
	});
	expect(review.mine.emails).toEqual({ entries: [] });
});

it.each([
	{ side: "local", mine: "", google: "Call David" },
	{ side: "Google", mine: "Call 大明", google: "" },
])("shows an empty note for a competing $side deletion", ({ mine, google }) => {
	const before = googlePerson(person({ note: "Follow up" }), "en");
	const previous = baseline(before, remote(before.fields), groups);
	const mapped = googlePerson(person({ note: mine }), "en");
	const current = remote({ biographies: google ? [{ value: google }] : [] });
	const plan = compare(mapped, current, groups, previous, "TW");
	const review = reviewData(mapped, current, groups, plan);
	expect(review.mine).toEqual({ notes: mine });
	expect(review.google).toEqual({ notes: google });
});

it("keeps a Google-only removal pending even when the remaining nickname matches", () => {
	const before = googlePerson(person({ nickname: "Dave" }), "en");
	const extra = { value: "Coach" };
	const original = remote({ nicknames: [...before.fields.nicknames, extra] });
	original.updateTime = "2026-05-01T12:00:00Z";
	const previous = baseline(before, original, groups);
	const mapped = googlePerson(person({ nickname: "Davy" }), "en");
	const current = remote(mapped.fields);
	current.updateTime = "2026-05-02T12:00:00Z";
	const plan = compare(mapped, current, groups, previous, "TW");
	expect(plan.conflicts).toEqual([]);
	expect(plan.writes.size).toBe(0);
	const saved = baseline(mapped, current, groups, previous, plan.changed);
	expect(JSON.parse(saved).nicknames).toMatchObject({
		google: expect.arrayContaining([extra, ...mapped.fields.nicknames]),
		updateTime: original.updateTime,
	});
});

it("sends a role tax ID like any labelled other detail in the Google biography", () => {
	const mapped = googlePerson(
		person({
			identities: [role({ contacts: [contact("other", "04595257", { label: "統一編號" })] })],
		}),
		"en",
	);
	expect(mapped.fields.biographies).toMatchObject([
		{ value: expect.stringContaining("other (統一編號): 04595257"), contentType: "TEXT_PLAIN" },
	]);
});

it("keeps incomplete contributor history out of undo fingerprints and incoming consent", () => {
	const legacy = baseline(david, remote({}), groups);
	const stamped = stamp(legacy, [david.id]);
	const current = remote({ nicknames: [{ value: "Fern" }] });
	expect(withoutContributors(stamped)).toBe(legacy);
	const preview = (json: string) => incomingPlan(david, current, groups, json, "US").payload;
	expect(preview(stamped)).toEqual(preview(legacy));
});

it("ignores dormant main evidence in field reads, comparisons, previews, copies and new writes", () => {
	const { dormant } = JSON.parse(readFileSync("test/fixtures/google/main-90d51f5.json", "utf8"));
	const raw = dormant.baseline_json;
	const clean = JSON.parse(raw);
	expect(clean.erased.writes.length).toBeGreaterThan(0);
	delete clean.erased;
	const plain = JSON.stringify(clean);
	const mapped = googlePerson(person({ note: "Fresh note" }), "zh-TW");
	const current = remote({ ...mapped.fields, biographies: [{ value: "Google note" }] });
	current.updateTime = "2027-01-01T00:00:00Z";
	expect(readBaseline(raw)).toEqual(clean);
	expect(copyBaseline(raw)).toBe(plain);
	expect(copyBaseline("  {}")).toBe("  {}");
	expect(linkIdentity(raw)).toBe(clean.linkId);
	expect(withoutContributors(raw)).toBe(plain);
	expect(stamp(raw, ["Lark"])).toBe(stamp(plain, ["Lark"]));
	expect(resetBaseline(raw)).toBe(resetBaseline(plain));
	expect(affected(raw, new Set())).toBe(true);
	const ids = new Set<string>(clean.phoneNumbers.contactIds);
	const returned = returnedContacts(raw, ids);
	expect(returned).toBe(returnedContacts(plain, ids));
	expect(JSON.parse(returned).phoneNumbers.returned).toEqual([0]);
	const { erased } = JSON.parse(raw);
	const saved = JSON.stringify({ ...JSON.parse(returned), erased });
	const keeper = person({ contacts: [contact("mobile", "+12025550173")] });
	const reclaimed = reclaimReturned(saved, keeper, "US");
	expect(reclaimed).toBe(reclaimReturned(returned, keeper, "US"));
	expect(JSON.parse(reclaimed).phoneNumbers.returned).toEqual([]);
	const plan = compare(mapped, current, groups, raw, "US");
	const other = compare(mapped, current, groups, plain, "US");
	expect({ ...plan, previous: undefined }).toEqual({ ...other, previous: undefined });
	expect(sendReviewData(mapped, current, groups, plan)).toEqual(
		sendReviewData(mapped, current, groups, other),
	);
	const incoming = incomingPlan(mapped, current, groups, raw, "US");
	expect(incoming).toEqual(incomingPlan(mapped, current, groups, plain, "US"));
	expect(incoming.payload).not.toHaveProperty("agreements");
	expect(baseline(mapped, current, groups, raw, [{ key: "biographies" }])).toBe(
		baseline(mapped, current, groups, plain, [{ key: "biographies" }]),
	);
});

it("strips main's Review origins from display, revisions, undo comparisons and deferred answers", () => {
	const { ordinary } = JSON.parse(readFileSync("test/fixtures/google/main-90d51f5.json", "utf8"));
	const payload = JSON.parse(ordinary.payload_json);
	expect(payload.agreements.nickname.written).toBeTruthy();
	delete payload.agreements;
	const clean = { ...ordinary, payload_json: JSON.stringify(payload) };
	for (const row of [
		ordinary,
		{
			...ordinary,
			payload_json: JSON.stringify({
				...payload,
				localJob: { roleId: "old" },
				destinationRoleId: "old",
			}),
		},
	]) {
		expect(reviewPayload(row, "google_update")).toEqual(payload);
		expect(withoutContributors(row.payload_json)).toBe(clean.payload_json);
		expect(toReviewItem(row)).toEqual(toReviewItem(clean));
	}
});

it("keeps a replacement beside the missing returned row and shifts later pending removals", () => {
	const rows = ["+12025550171", "+12025550172", "+12025550173"].map((value) => ({
		type: "Mobile",
		value,
	}));
	const replacement = { type: "Desk", value: "+12025550174" };
	const prior = {
		mine: rows.slice(0, 2),
		google: rows,
		updateTime: null,
		returned: [0, 1],
		removals: { 2: { contactId: "third" } },
		resend: [],
	};
	const current = [...rows.slice(1), replacement];
	const result = david.agreedRows("phoneNumbers", prior, current, "US");
	expect(result?.missing).toBe(true);
	expect(result?.prior.google).toEqual([rows[0], replacement, ...rows.slice(1)]);
	expect(result?.prior.returned).toEqual([0, 2]);
	expect(result?.prior.removals).toEqual({ 3: { contactId: "third" } });
	expect(result?.prior.resend).toEqual([replacement, rows[2]]);
	expect(david.agreedRows("phoneNumbers", prior, current, "US", true)).toEqual({
		prior,
		missing: false,
	});
	expect(
		david.agreedRows(
			"phoneNumbers",
			prior,
			[...current, { ...replacement, value: "+12025550175" }],
			"US",
		)?.prior.google,
	).toEqual(rows);
});

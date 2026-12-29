import { expect, it } from "vitest";
import { contact, person, role } from "../../../test/helpers/person-detail.ts";
import { googleConflictSchema } from "../../shared/google.ts";
import type { Fields } from "./fields.ts";
import { ManagedGroups } from "./labels.ts";
import { baseline, compare, googlePerson, projection, redactSent, reviewData } from "./mapping.ts";
import type { Remote } from "./people.ts";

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

it("keeps an owner's identical echo but drops a relabelled echo of a hidden phone", () => {
	const masterKey = Buffer.alloc(32, 1);
	const mapped = googlePerson(
		person({ contacts: [contact("mobile", "+886912111222")] }),
		"en",
		masterKey,
	);
	const phones = mapped.fields.phoneNumbers;
	const prior = JSON.parse(baseline(mapped, remote(mapped.fields), groups));
	prior.phoneNumbers = redactSent(masterKey, "phoneNumbers", prior.phoneNumbers);
	const echoed = remote({ phoneNumbers: [...phones, { ...phones[0], type: "Desk" }] });
	const saved = baseline(mapped, echoed, groups, JSON.stringify(prior), [{ key: "phoneNumbers" }]);
	expect(JSON.parse(saved).phoneNumbers.google).toEqual(phones);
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

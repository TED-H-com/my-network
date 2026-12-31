import { isDeepStrictEqual as equal } from "node:util";
import type { CountryCode } from "libphonenumber-js/max";
import { joinBilingual } from "../../shared/bilingual.ts";
import {
	type ContactEdit,
	contactEditSchema,
	type PersonEdit,
	personEditSchema,
} from "../../shared/edit.ts";
import type { GoogleValues } from "../../shared/google.ts";
import { splitExtension } from "../../shared/phone.ts";
import type { ReviewPayloads } from "../../shared/review.ts";
import {
	contactKey,
	findPrimary,
	matchingGoogle,
	type Pair,
	parts,
	pool,
	same,
} from "./entries.ts";
import { type Field, type Fields, fieldNames, reviewKeys } from "./fields.ts";
import type { ManagedGroups } from "./labels.ts";
import {
	type Agreement,
	type BaselineChange,
	combinedReviewHash,
	compare,
	differences,
	full,
	type Mapped,
	multipleNotes,
	projection,
	readAgreement,
	readBaseline,
	resource,
	reviewData,
	reviewHash,
	snapshot,
} from "./mapping.ts";
import type { Remote } from "./people.ts";

type ContactField = "phoneNumbers" | "emailAddresses" | "urls" | "addresses";
type Incoming = NonNullable<ReviewPayloads["google_conflict"]["received"]>;
type Match = Pair & { index?: number; primary?: boolean; ambiguous?: boolean; fallback?: string };
type Removal = NonNullable<Agreement["removals"]>[string];
type ReturnedContact = { key: Field; changed: boolean };

function returnedOrigin(prior: Agreement, { found, index }: Match): Removal | undefined {
	if (!found || (!prior.returned && !prior.removals)) return;
	// matchingGoogle can retire an earlier occurrence. Use the original
	// Google slot, then carry its origin to the slot in the new snapshot.
	const slot = prior.google.indexOf(found);
	if (prior.removals?.[slot]) return prior.removals[slot];
	const contactId = index === undefined ? undefined : prior.contactIds?.[index];
	return contactId && prior.returned?.includes(slot)
		? { contactId, written: prior.written }
		: undefined;
}

// Date.parse alone would collapse every write in the same millisecond.
export function instant(time: string) {
	const fraction = /\.(\d+)/.exec(time)?.[1] ?? "";
	return (
		BigInt(Math.floor(Date.parse(time) / 1000)) * 1000000000n + BigInt(fraction.padEnd(9, "0"))
	);
}

// Import can leave a role detail pending before a similar personal one.
// Reserve recorded pairs first, including when two local rows look identical.
function recordedFirst<T>(rows: T[], carried: Agreement["carried"]) {
	const rank = (index: number) => (carried?.[index] ? 0 : 1);
	return [...rows.entries()].sort(([a], [b]) => rank(a) - rank(b));
}

function contacts(
	key: ContactField,
	prior: Agreement,
	current: Fields[],
	mapped: Mapped,
	region: CountryCode,
) {
	const remaining = pool(key, current, region);
	const saved = pool(key, prior.google, region);
	const owners = new Map<Fields, number>();
	// After “Keep Google’s”, a recorded row may already be gone from Google.
	// Reserve exact recorded pairs, then other exact matches, before trying
	// normalized values that could belong to a different sibling.
	const unpaired = new Map(recordedFirst(prior.mine, prior.carried));
	for (const exact of [true, false]) {
		for (const [i, old] of unpaired) {
			const match = saved.take(prior.carried?.[i] ?? old, exact);
			if (!match) continue;
			owners.set(match, i);
			unpaired.delete(i);
		}
	}
	// Reserve exact matches first so a changed sibling cannot steal one.
	const matches: Match[] = prior.google.map((found) => ({
		found,
		next: remaining.take(found, true),
	}));
	for (const pair of matches) {
		const found = pair.found;
		if (!found) continue;
		pair.next ??= remaining.take(found);
		const index = owners.get(found);
		if (index !== undefined) pair.index = index;
		if (prior.google.filter((other) => same(key, other, found)).length > 1) pair.ambiguous = true;
	}
	// A Google-only row cannot claim a detail that still belongs to a sibling.
	// Older agreements may have only a value, without a local detail ID.
	const reserved = new Set<string>();
	const ids = mapped.contactIds[key];
	const local = mapped.fields[key].map((row, i) => ({
		id: ids?.[i],
		value: contactKey(key, row, region),
	}));
	const owner = (pair: Match) =>
		pair.index === undefined ? undefined : prior.contactIds?.[pair.index];
	for (const pair of matches) {
		if (!pair.next || !pair.found) continue;
		const id = owner(pair);
		if (id) reserved.add(id);
		else if (same(key, pair.found, pair.next)) {
			const value = contactKey(key, pair.next, region);
			for (const row of local) if (row.id && row.value === value) reserved.add(row.id);
		}
	}
	let unmatchedRemoval = false;
	for (const pair of matches) {
		if (!pair.found || owner(pair)) continue;
		const value = contactKey(key, pair.found, region);
		const candidates = local.filter(
			(row) => row.id && !reserved.has(row.id) && row.value === value,
		);
		const id = candidates.length === 1 && candidates[0]?.id;
		if (id) pair.fallback = id;
		else if (!pair.next) unmatchedRemoval = true;
	}
	// A replacement with a different normalized value is a removal plus an
	// addition. If the old half is ambiguous, don't apply just the new half.
	for (const next of remaining.available)
		matches.push({ next, found: undefined, ambiguous: unmatchedRemoval });
	return matches;
}

function primaries(
	key: "organizations" | "nicknames",
	prior: Agreement,
	current: Fields[],
	rendered: Fields | undefined,
) {
	const agreed = prior.keptPastJob || !prior.mine.length ? undefined : prior.carried?.[0];
	const old = agreed && findPrimary(key, agreed, prior.google);
	const now = agreed && findPrimary(key, agreed, current, prior.google, rendered);
	const matches: Match[] = [];
	if (old || now)
		matches.push({
			found: old,
			next: now,
			primary: true,
			ambiguous: !now && current.some((row) => !prior.google.some((prev) => same(key, row, prev))),
		});
	const others = new Set(current.filter((row) => row !== now));
	for (const found of prior.google) {
		if (found === old) continue;
		const next = [...others].find((row) => same(key, found, row));
		if (next) others.delete(next);
		matches.push({ found, next });
	}
	for (const next of others)
		matches.push({
			next,
			found: undefined,
			primary: key === "nicknames" && !agreed && !prior.google.length && current.length === 1,
		});
	return matches;
}

function pairsFor(
	key: Exclude<Field, "memberships">,
	prior: Agreement,
	current: Fields[],
	mapped: Mapped,
	region: CountryCode,
): Match[] {
	if (key === "names" || key === "biographies")
		return [{ found: prior.google[0], next: current[0] }];
	if (key === "organizations" || key === "nicknames") {
		const switched = prior.language && prior.language !== mapped.language;
		return primaries(key, prior, current, switched ? mapped.fields[key][0] : undefined);
	}
	return contacts(key, prior, current, mapped, region);
}

// People API predefined types are field-specific. Never use formattedType as
// the label: its locale is Google's, which can differ from the export language.
const commonLabels = {
	home: ["住家", "Home"],
	work: ["公司", "Work"],
	other: ["其他", "Other"],
};
const typeLabels: Record<ContactField, Record<string, string[]>> = {
	addresses: commonLabels,
	emailAddresses: commonLabels,
	phoneNumbers: {
		...commonLabels,
		mobile: ["手機", "Mobile"],
		homeFax: ["住家傳真", "Home fax"],
		workFax: ["公司傳真", "Work fax"],
		otherFax: ["其他傳真", "Other fax"],
		pager: ["呼叫器", "Pager"],
		workMobile: ["公司手機", "Work mobile"],
		workPager: ["公司呼叫器", "Work pager"],
		main: ["總機", "Main"],
		googleVoice: ["Google Voice", "Google Voice"],
	},
	urls: {
		...commonLabels,
		blog: ["部落格", "Blog"],
		profile: ["個人檔案", "Profile"],
		homePage: ["首頁", "Home page"],
		ftp: ["FTP", "FTP"],
		reservations: ["預約", "Reservations"],
		appInstallPage: ["應用程式安裝頁面", "App install page"],
	},
};

export function contactValue(key: ContactField, row: Fields, language: Mapped["language"]) {
	const raw = typeof row.type === "string" ? row.type : "";
	const labels = typeLabels[key];
	const label = Object.hasOwn(labels, raw)
		? labels[raw]?.[language === "en" ? 1 : 0]
		: raw.trim() && (!row.formattedType || row.formattedType === raw)
			? raw
			: undefined;
	const value = String(row.value ?? "");
	const type = raw.trim().toLowerCase().replace(/[ _-]/g, "");
	const work = [
		"work",
		"workfax",
		"workmobile",
		"workpager",
		"workphone",
		"office",
		"companymain",
	].includes(type);
	const phone = splitExtension(value.replace(/,(\d+)$/, " x$1"));
	const kind =
		key === "emailAddresses"
			? "email"
			: key === "urls"
				? "website"
				: ["fax", "workfax", "homefax", "otherfax"].includes(type)
					? "fax"
					: ["mobile", "workmobile"].includes(type)
						? "mobile"
						: "phone";
	const detail: ContactEdit = {
		id: null,
		kind,
		label: label ?? "",
		value: key === "phoneNumbers" ? phone.number : value,
		valueLatin: "",
		extension: key === "phoneNumbers" ? phone.extension : "",
		isPrimary: false,
		status: "active",
	};
	return { work, detail };
}

function takeContact(
	key: ContactField,
	pair: Match,
	prior: Agreement,
	mapped: Mapped,
	edit: PersonEdit,
	region: CountryCode,
	received: Incoming,
) {
	const { found, next, index } = pair;
	if (key === "addresses" || pair.ambiguous) return false;
	const ids = mapped.contactIds[key];
	const id = index === undefined ? undefined : prior.contactIds?.[index];
	// A local change of kind or a retired detail cannot be treated as the
	// old phone/email/website even if its database id still exists.
	if (id && !ids?.includes(id)) return false;
	const target = id ?? pair.fallback;
	const lists = [
		edit.contacts,
		...edit.identities.filter((role) => role.isCurrent).map((role) => role.contacts),
	];
	const list = lists.find((values) => values.some((c) => c.id === target && c.status === "active"));
	const existing = list?.find((c) => c.id === target);
	if (found && (!existing || !list)) return false;
	if (!next) {
		if (!list || !existing || existing.valueLatin) return false;
		list.splice(list.indexOf(existing), 1);
		return true;
	}
	const { work, detail } = contactValue(key, next, mapped.language);
	if (!detail.value.trim() || !contactEditSchema.safeParse(detail).success) return false;
	if (found && existing) {
		if (detail.label && found.type !== next.type) existing.label = detail.label;
		if (found.value !== next.value) {
			existing.value = detail.value;
			existing.extension = detail.extension;
		}
		return true;
	}
	const value = contactKey(key, next, region);
	const matching = mapped.fields[key].filter((row) => contactKey(key, row, region) === value);
	if (matching.length)
		return matching.length === 1 && mapped.fields[key].some((row) => same(key, row, next));
	const role = work ? edit.identities.find((i) => i.isCurrent && i.isPrimary) : undefined;
	const destination = role?.contacts ?? edit.contacts;
	if (destination.length >= 100) return false;
	destination.push(detail);
	received.destinations.push({
		value: String(next.value),
		role: role ? joinBilingual(role.organization) : null,
	});
	return true;
}

function takeLabels(
	prior: Agreement,
	current: Fields[],
	groups: ManagedGroups,

	edit: PersonEdit,
	received: Incoming,
) {
	const ids = (rows: Fields[]) =>
		new Set(rows.map((row) => String(resource(row))).filter((id) => groups.byResource.has(id)));
	const old = ids(prior.google),
		now = ids(current);
	const removed = [...old].filter((id) => !now.has(id)),
		added = [...now].filter((id) => !old.has(id));
	if (!removed.length && !added.length) return false;
	const names = (list: string[]) => list.map((id) => groups.byResource.get(id) ?? "").sort();
	received.before.labels = names(removed);
	received.after.labels = names(added);
	for (const id of [...removed, ...added]) {
		const candidates = groups.tags.filter((t) => groups.byTag.get(t.id) === id);
		const tag = candidates[0];
		if (!tag || candidates.length !== 1) {
			received.manual.push("labels");
			continue;
		}
		const index = edit.tags.findIndex((t) => t.category === tag.category && t.name === tag.name);
		if (added.includes(id) && index < 0) {
			if (edit.tags.length >= 200) received.manual.push("labels");
			else edit.tags.push({ name: tag.name, category: tag.category, source: "user" });
		}
		if (removed.includes(id) && index >= 0) edit.tags.splice(index, 1);
	}
	return true;
}

function takeRow(
	key: Exclude<Field, "memberships">,
	pair: Match,
	prior: Agreement,
	mapped: Mapped,
	edit: PersonEdit,
	region: CountryCode,
	received: Incoming,
) {
	const { found, next } = pair;
	if (key === "organizations" || key === "biographies") return false;
	if (key === "names") {
		const reading = String(next?.phoneticFamilyName ?? "");
		if (reading.length > 200) return false;
		if ((found?.phoneticFamilyName ?? "") !== reading) edit.reading = reading;
		const rest = (row: Fields | undefined) => ({ ...row, phoneticFamilyName: "" });
		return differences(key, [{ found: rest(found), next: rest(next) }]).mine.orderOnly === true;
	}
	if (key === "nicknames") {
		if (!pair.primary || pair.ambiguous || String(next?.value ?? "").length > 200) return false;
		edit.nickname = String(next?.value ?? "");
		return true;
	}
	return takeContact(key, pair, prior, mapped, edit, region, received);
}

export function knownTags(mapped: Mapped, groups: ManagedGroups) {
	return { ...mapped, tagIds: mapped.tagIds.filter((id) => groups.byTag.has(id)) };
}

function incomingDifferences(
	key: Exclude<Field, "memberships">,
	pairs: Match[],
	received: Incoming,
) {
	const changed = new Set<Match>();
	for (const pair of pairs) {
		if (differences(key, [pair]).mine.orderOnly) continue;
		changed.add(pair);
	}
	if (!changed.size) return;
	const display = differences(key, [...changed]);
	received.before[reviewKeys[key]] = display.google;
	received.after[reviewKeys[key]] = display.mine;
	return changed;
}

type IncomingReview = {
	mapped: Mapped;
	region: CountryCode;
	edit: PersonEdit;
	received: Incoming;
	returned: ReturnedContact[];
};

function compareLocalField(
	key: Field,
	saved: Fields,
	mine: Fields[],
	current: Fields[],
	mapped: Mapped,
	region: CountryCode,
) {
	const verified = mapped.agreedRows(key, saved[key], current, region, true);
	const prior = verified?.prior ?? readAgreement(key, saved[key]);
	if (!prior) return;
	const original =
		key !== "memberships" && prior.language && prior.language !== mapped.language
			? mapped.render(prior.language)[key]
			: mine;
	const localEdit =
		key === "memberships" ? !equal(prior.tagIds, mapped.tagIds) : !equal(original, prior.mine);
	return { key, prior, current, mine, localEdit };
}

type IncomingField = NonNullable<ReturnType<typeof compareLocalField>>;

function shouldReviewField({ key, prior }: IncomingField, remote: Remote, only?: Field[]) {
	if (only) return only.includes(key);
	return !(
		prior.updateTime &&
		remote.updateTime &&
		Number.isFinite(Date.parse(prior.updateTime)) &&
		instant(remote.updateTime) <= instant(prior.updateTime)
	);
}

function recordReturned(
	{ key, prior, current }: IncomingField,
	pair: Match,
	edited: boolean,
	{ returned, received }: IncomingReview,
	change: BaselineChange,
) {
	const { next } = pair;
	const origin = returnedOrigin(prior, pair);
	if (!origin) return false;
	// Undo already moved the local detail back. Keep mine removes
	// Google's occurrence, even if Google changed its label.
	returned.push({ key, changed: edited });
	if (edited) received.manual.push(reviewKeys[key]);
	if (next) {
		change.removals ??= {};
		change.removals[current.indexOf(next)] = origin;
	}
	return true;
}

function shouldResendRow(key: Exclude<Field, "memberships">, pair: Match, exact: boolean) {
	return (
		key === "names" ||
		key === "biographies" ||
		pair.primary ||
		pair.index !== undefined ||
		(!pair.found && (exact || key === "addresses"))
	);
}

function carryPrimary(
	change: BaselineChange,
	prior: Agreement,
	resend: Fields[],
	changed: Set<Match>,
) {
	if (change.key !== "organizations" && change.key !== "nicknames") return false;
	if (resend[0]) change.carried = { 0: resend[0] };
	else if (prior.carried) change.carried = prior.carried;
	if (prior.keptPastJob) change.keptPastJob = true;
	// A separate nickname or past job does not authorize replacing a
	// value the owner previously chose to keep in Google.
	return ![...changed].some((pair) => pair.primary);
}

function reviewField(field: IncomingField, review: IncomingReview, groups: ManagedGroups) {
	const { key, prior, current, localEdit, mine } = field;
	const { mapped, region, edit, received } = review;
	const change: BaselineChange = { key };
	const removals: Fields[] = [];
	if (key === "memberships") {
		if (!takeLabels(prior, current, groups, edit, received)) return;
		return { change, resend: current, removals, keepPrimary: false };
	}

	// Leave matching edits to compare, but still show unrelated
	// Google changes in the same field.
	const google =
		localEdit || prior.language !== mapped.language
			? matchingGoogle(key, prior, mine, current, mapped.contactIds[key])
			: prior.google;
	if (equal(google, current)) return;
	const pairs = pairsFor(key, { ...prior, google }, current, mapped, region);
	const changed = incomingDifferences(key, pairs, received);
	if (!changed) return;
	if (key === "biographies" && multipleNotes(google, current)) {
		received.before.notes = { entries: google.map(full) };
		received.after.notes = { entries: current.map(full) };
	}

	const resend: Fields[] = [];
	for (const pair of pairs) {
		const edited = changed.has(pair);
		if (recordReturned(field, pair, edited, review, change)) {
			if (pair.next) removals.push(parts(key, pair.next));
			continue;
		}
		const exact = edited && takeRow(key, pair, prior, mapped, edit, region, received);
		if (edited && !exact) received.manual.push(reviewKeys[key]);
		if (!pair.next || !shouldResendRow(key, pair, exact)) continue;
		const { index } = pair;
		const local = !edited && index !== undefined && prior.mine[index];
		resend.push(local || parts(key, pair.next));
		if (index === undefined || !prior.carried?.[index]) continue;
		const id = prior.contactIds?.[index];
		if (!id) continue;
		if (!local) {
			// A relabel can be followed by another review before the first send.
			change.acceptedContacts ??= new Map();
			change.acceptedContacts.set(id, parts(key, pair.next));
			continue;
		}
		change.untouched ??= [];
		change.untouched.push({
			id,
			local,
			original: parts(key, pair.next),
			sharedWork: prior.sharedWorkIds?.includes(id) ?? false,
		});
	}
	const keepPrimary = carryPrimary(change, prior, resend, changed);
	return { change, resend, removals, keepPrimary, pairs };
}

function prepareKeepMine(
	{ key, prior, current, localEdit, mine }: IncomingField,
	{ change, resend, removals, keepPrimary, pairs }: NonNullable<ReturnType<typeof reviewField>>,
	{ mapped, received }: IncomingReview,
) {
	if (keepPrimary) {
		const reverse = { ...prior, mine, google: current, language: mapped.language, resend: mine };
		if (prior.resend || localEdit) change.resend = prior.resend ?? prior.mine;
		return reverse;
	}
	// Reuse the send's per-entry decisions, treating only the matched
	// Google rows as the starting point for an explicit Keep mine.
	const reverse = {
		...prior,
		removals: undefined,
		returned: undefined,
		google: current,
		language: mapped.language,
		resend: [...resend, ...removals],
		...(key === "memberships" && { tagIds: mapped.tagIds }),
	};
	if (localEdit || received.manual.includes(reviewKeys[key])) change.resend = resend;
	else if (prior.resend && prior.contactIds) {
		// A merge can leave local details pending without any subsequent edit.
		// Match each agreed occurrence once, before Take changes the row order.
		const agreed = new Set(prior.resend);
		const untouched = new Set(change.untouched?.map(({ id }) => id));
		change.pendingContacts = new Map();
		for (const [i, id] of recordedFirst(prior.contactIds, prior.carried)) {
			const match = [...agreed].find((row) => equal(row, prior.mine[i]));
			if (match) {
				agreed.delete(match);
				continue;
			}
			// Taking a label alone leaves our spelling pending, even across
			// another review. A changed or removed address settles it instead.
			const pair =
				key === "emailAddresses" && !untouched.has(id)
					? pairs?.find((item) => item.index === i)
					: undefined;
			if (pair?.found && pair.found.value !== prior.mine[i]?.value) {
				if (pair.next && pair.next.value === pair.found.value)
					change.pendingContacts.set(id, String(pair.next.value));
			} else if (!prior.carried?.[i] || untouched.has(id))
				change.pendingContacts.set(id, undefined);
		}
	}
	return reverse;
}

export function incomingChanges(
	mapped: Mapped,
	remote: Remote,
	groups: ManagedGroups,
	previous: string,
	region: CountryCode,
	only?: Field[],
) {
	const saved = readBaseline(previous);
	const mine = projection(knownTags(mapped, groups), groups);
	const edit = mapped.edit();
	const received: Incoming = {
		before: {},
		after: {},
		manual: [],
		destinations: [],
		updateTime: remote.updateTime,
	};
	const changes: BaselineChange[] = [];
	const returned: ReturnedContact[] = [];
	let local = false;
	const reverse: Fields = {};
	const review = { mapped, region, edit, received, returned };
	for (const key of fieldNames) {
		const current = snapshot(remote, key, groups);
		const field = compareLocalField(key, saved, mine[key], current, mapped, region);
		if (!field) continue;
		local ||= field.localEdit;
		if (!shouldReviewField(field, remote, only)) continue;
		const result = reviewField(field, review, groups);
		if (!result) continue;
		reverse[key] = prepareKeepMine(field, result, review);
		changes.push(result.change);
	}
	received.manual = [...new Set(received.manual)];
	return {
		edit: personEditSchema.parse(edit),
		changes,
		returned,
		received,
		local,
		reverse: { ...saved, ...reverse },
	};
}

export function incomingPlan(
	mapped: Mapped,
	remote: Remote,
	groups: ManagedGroups,
	previous: string,
	region: CountryCode,
	incoming = incomingChanges(mapped, remote, groups, previous, region),
) {
	const { edit, changes, received, local, reverse, returned } = incoming;
	const plan = compare(knownTags(mapped, groups), remote, groups, JSON.stringify(reverse), region);
	plan.conflicts = changes.map((change) => change.key);
	const preview = reviewData(mapped, remote, groups, {
		...plan,
		conflicts: plan.conflicts.filter((key) => plan.writes.has(key)),
	});
	const update = !local;
	const mineShown: GoogleValues = update ? { ...received.before } : preview.mine;
	// Previously in Google still shows the old row. Only the proposed
	// local side reflects that it has already gone back to its owner.
	for (const { key, changed } of returned) {
		const name = reviewKeys[key];
		if (update && changed && name !== "labels" && name !== "notes")
			mineShown[name] = preview.mine[name] ?? { entries: [] };
	}
	const google = update ? received.after : preview.google;
	// A merge can assign a legacy link its first identity without changing
	// any field agreement. Undo checks the identity on the link itself.
	const agreements = readBaseline(previous);
	delete agreements.linkId;
	delete agreements.contributors;
	delete agreements.contributorsIncomplete;
	const previewHash = reviewHash({
		previous: agreements,
		edit,
		received,
		remote: fieldNames.map((k) => snapshot(remote, k, groups)),
		update,
	});
	const hash = combinedReviewHash(preview.hash, previewHash);
	const payload = {
		...preview,
		previewHash,
		hash,
		mine: mineShown,
		google,
		received,
	};
	return { payload, update, edit, changes, plan };
}

// A send question shows the proposed write. Taking instead needs a separate,
// consent-bound preview of the incoming edits within those same fields.
export function sendReviewData(
	mapped: Mapped,
	remote: Remote,
	groups: ManagedGroups,
	plan: ReturnType<typeof compare>,
) {
	const question = reviewData(mapped, remote, groups, plan);
	const incoming = incomingChanges(
		mapped,
		remote,
		groups,
		plan.previous,
		plan.region,
		plan.conflicts,
	);
	const take = incoming.received;
	const { before, after, manual, destinations } = take;
	const previewHash = reviewHash({
		edit: incoming.edit,
		before,
		after,
		manual,
		destinations,
	});
	const hash = combinedReviewHash(question.hash, previewHash);
	return {
		...question,
		previewHash,
		hash,
		take,
	};
}

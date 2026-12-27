import type { CountryCode } from "libphonenumber-js/max";
import { type Bilingual, matchKey, organizationKey } from "../../shared/bilingual.ts";
import type { CardDraft } from "../../shared/extraction.ts";
import type { PersonDetail } from "../../shared/model.ts";
import { type MatchReason, type PersonCandidate, reviewSubject } from "../../shared/review.ts";
import type { ContactKind } from "../../shared/vocab.ts";
import type { AppContext } from "../context.ts";
import type { Queryable } from "../db/schema.ts";
import { chunk, groupBy, inChunks } from "../db/util.ts";
import { normalizeContact } from "./normalize.ts";
import { loadPersonDetails } from "./people-read.ts";
import { askReviewItem } from "./review.ts";
import { defaultRegion } from "./settings.ts";

/**
 * Finding stored people who may be the person on a card, or the same person as another record.
 *
 * This only ever produces suggestions with their reasons. Nothing here merges, links or changes a
 * record: the owner decides, every time.
 */

export interface PersonProbe {
	name: Bilingual;
	organizations: Bilingual[];
	contacts: Array<{ kind: ContactKind; value: string }>;
	/** A record that must not be offered as its own duplicate. */
	excludePersonId?: string | null;
}

export interface CandidateOptions {
	defaultRegion: CountryCode;
	limit?: number;
	/** Best face similarity per person, when the caller compared faces. */
	faceMatches?: ReadonlyMap<string, number>;
}

/** How much each kind of evidence counts. Combined as independent evidence, for ordering only. */
const WEIGHT: Record<MatchReason, number> = {
	email: 0.9,
	mobile: 0.85,
	name_and_organization: 0.8,
	name: 0.5,
	phone: 0.3,
	face: 0,
};

export function probeFromDraft(draft: CardDraft): PersonProbe {
	return {
		name: draft.person.name,
		organizations: draft.identities.map((identity) => identity.organization),
		contacts: [
			...draft.identities.flatMap((identity) => identity.contacts),
			...draft.sharedContacts,
		].map((contact) => ({
			kind: contact.kind,
			value: contact.value !== "" ? contact.value : contact.valueLatin,
		})),
	};
}

export function probeFromDetail(person: PersonDetail): PersonProbe {
	return {
		name: person.name,
		organizations: person.identities
			.map((identity) => identity.organization?.name)
			.filter((name): name is Bilingual => name !== undefined),
		contacts: [
			...person.identities.flatMap((identity) => identity.contacts),
			...person.contacts,
		].map((contact) => ({
			kind: contact.kind,
			value: contact.value !== "" ? contact.value : contact.valueLatin,
		})),
		excludePersonId: person.id,
	};
}

export function latinNameWords(name: string): string[] {
	return name
		.normalize("NFKC")
		.split(/[\s\p{P}\p{S}]+/u)
		.map(matchKey)
		.filter((word) => word !== "");
}

/**
 * A Latin name may be printed in either order ("David Wang", "WANG David"). For short names every
 * order of the words is tried; a CJK name is compared as it stands.
 */
function latinNameKeys(name: string): string[] {
	const words = latinNameWords(name);
	if (words.length === 0) return [];
	if (words.length > 3) return [words.join("")];
	const orders = new Set<string>();
	const permute = (rest: string[], built: string) => {
		if (rest.length === 0) {
			orders.add(built);
			return;
		}
		for (const [index, word] of rest.entries()) {
			permute([...rest.slice(0, index), ...rest.slice(index + 1)], built + word);
		}
	};
	permute(words, "");
	return [...orders];
}

const orgKeysOf = (name: Bilingual): string[] =>
	[name.local, name.latin]
		.filter((side) => side.trim() !== "")
		.map(organizationKey)
		.filter((key) => key !== "");

export async function findPersonCandidates(
	db: Queryable,
	probe: PersonProbe,
	options: CandidateOptions,
): Promise<PersonCandidate[]> {
	const [matches] = await findCandidateBatch(db, [probe], options);
	return matches ?? [];
}

function probeKeys(probe: PersonProbe, options: CandidateOptions) {
	const wanted = new Map<string, ContactKind>();
	for (const contact of probe.contacts) {
		if (contact.kind !== "email" && contact.kind !== "mobile" && contact.kind !== "phone") continue;
		const { normalized } = normalizeContact(contact.kind, contact.value, options.defaultRegion);
		if (normalized === "") continue;
		// A number seen once as a mobile number is treated as one.
		if (wanted.get(normalized) !== "mobile") wanted.set(normalized, contact.kind);
	}
	return {
		probe,
		wanted,
		local: matchKey(probe.name.local),
		latin: latinNameKeys(probe.name.latin),
		organizations: new Set(probe.organizations.flatMap(orgKeysOf)),
	};
}

/** Share the indexed reads across a preview page. Scores, exclusions and limits stay per probe. */
export async function findCandidateBatch(
	db: Queryable,
	probes: readonly PersonProbe[],
	options: CandidateOptions,
): Promise<PersonCandidate[][]> {
	const keys = probes.map((probe) => probeKeys(probe, options));
	const contactRows = await inChunks(
		keys.flatMap((k) => [...k.wanted.keys()]),
		(part) =>
			db
				.selectFrom("contact_point")
				.innerJoin("person", "person.id", "contact_point.person_id")
				.select([
					"contact_point.person_id as person_id",
					"contact_point.kind as kind",
					"contact_point.normalized as normalized",
				])
				.where("contact_point.normalized", "in", part)
				.where("contact_point.kind", "in", ["email", "mobile", "phone"])
				.where("person.status", "!=", "merged")
				.execute(),
	);

	const contacts = groupBy(contactRows, (row) => row.normalized);
	const localKeys = new Set(keys.map((k) => k.local).filter(Boolean));
	const latinKeys = new Set(keys.flatMap((k) => k.latin));
	const names = await inChunks([...localKeys, ...latinKeys], (part) => {
		const local = part.filter((key) => localKeys.has(key));
		const latin = part.filter((key) => latinKeys.has(key));
		const query = db
			.selectFrom("person")
			.select(["id", "name_key_local", "name_key_latin"])
			.where("status", "!=", "merged")
			.where((eb) => {
				const conditions = [];
				if (local.length) conditions.push(eb("name_key_local", "in", local));
				if (latin.length) conditions.push(eb("name_key_latin", "in", latin));
				return eb.or(conditions);
			});
		// A common name must not crowd out the other probes in a batch.
		return (probes.length === 1 ? query.limit(200) : query).execute();
	});
	const local = groupBy(names, (row) => row.name_key_local);
	const latin = groupBy(names, (row) => row.name_key_latin);
	const matches = keys.map((k) => {
		const ids = new Set<string>();
		const groups = k.latin.map((key) => latin.get(key));
		if (k.local) groups.unshift(local.get(k.local));
		for (const group of groups) {
			for (const row of group ?? []) {
				if (ids.size >= 200) break;
				ids.add(row.id);
			}
		}
		ids.delete(k.probe.excludePersonId ?? "");
		return { ...k, namedIds: [...ids] };
	});
	const namedIds = matches.flatMap((k) => (k.organizations.size ? k.namedIds : []));
	const roles = await inChunks(namedIds, (part) =>
		db
			.selectFrom("identity")
			.innerJoin("organization", "organization.id", "identity.organization_id")
			.select([
				"identity.person_id as person_id",
				"organization.name_key_local as key_local",
				"organization.name_key_latin as key_latin",
			])
			.where("identity.person_id", "in", part)
			.execute(),
	);

	const byPerson = groupBy(roles, (row) => row.person_id);
	return matches.map(({ probe, wanted, namedIds, organizations }) => {
		const reasons = new Map<string, Set<MatchReason>>();
		const add = (personId: string, reason: MatchReason) => {
			if (personId === probe.excludePersonId) return;
			const set = reasons.get(personId) ?? new Set<MatchReason>();
			set.add(reason);
			reasons.set(personId, set);
		};

		// --- contact details: the same e-mail address or number ------------------------------------
		for (const [key, probeKind] of wanted) {
			for (const row of contacts.get(key) ?? []) {
				if (probeKind === "email" || row.kind === "email") {
					if (probeKind === row.kind) add(row.person_id, "email");
				} else {
					add(row.person_id, probeKind === "mobile" || row.kind === "mobile" ? "mobile" : "phone");
				}
			}
		}
		for (const id of namedIds) {
			add(id, "name");
			for (const role of byPerson.get(id) ?? []) {
				if (organizations.has(role.key_local) || organizations.has(role.key_latin))
					add(id, "name_and_organization");
			}
		}
		for (const personId of options.faceMatches?.keys() ?? []) add(personId, "face");

		const candidates: PersonCandidate[] = [];
		for (const [personId, set] of reasons) {
			const faceSimilarity = options.faceMatches?.get(personId) ?? null;
			let miss = 1;
			for (const reason of set) {
				// A name that also matches at the organisation is one piece of evidence, not two.
				if (reason === "name" && set.has("name_and_organization")) continue;
				const weight =
					reason === "face" ? Math.min(0.95, Math.max(0, faceSimilarity ?? 0)) : WEIGHT[reason];
				miss *= 1 - weight;
			}
			candidates.push({
				personId,
				reasons: [...set].sort(),
				faceSimilarity,
				score: Math.round((1 - miss) * 1000) / 1000,
			});
		}
		candidates.sort((a, b) => b.score - a.score || (a.personId < b.personId ? -1 : 1));
		return candidates.slice(0, options.limit ?? 5);
	});
}

/** A shared office line alone says "colleagues", not "the same person". */
const PAIR_THRESHOLD = 0.5;

/**
 * Whether a candidate is worth interrupting the owner for. A strong resemblance is, by itself.
 * A mild one is not: with a few hundred people stored, nearly every new face mildly resembles
 * somebody. Nor is a shared office line. Either still counts together with other evidence, and
 * every candidate stays on the list the owner sees when looking at the card.
 */
export function worthAsking(candidate: PersonCandidate, strongFaceThreshold: number): boolean {
	if (candidate.faceSimilarity !== null && candidate.faceSimilarity >= strongFaceThreshold) {
		return true;
	}
	if (candidate.reasons.every((reason) => reason === "face")) return false;
	return candidate.score >= PAIR_THRESHOLD;
}

/**
 * Looks through all stored people for pairs that may be one person and opens a review item for
 * each pair. A pair the owner already answered ("not the same person") is not asked again.
 */
export async function scanDuplicatePeople(
	ctx: Pick<AppContext, "db" | "now">,
): Promise<{ scanned: number; opened: number }> {
	const at = ctx.now().toISOString();
	const region = await defaultRegion(ctx.db);
	const people = await ctx.db
		.selectFrom("person")
		.select("id")
		.where("status", "=", "active")
		.orderBy("id")
		.execute();
	let opened = 0;
	for (const part of chunk(
		people.map((row) => row.id),
		100,
	)) {
		for (const person of await loadPersonDetails(ctx.db, part)) {
			const candidates = await findPersonCandidates(ctx.db, probeFromDetail(person), {
				defaultRegion: region,
				limit: 10,
			});
			for (const candidate of candidates) {
				// Each pair is examined from both sides; open it once, from the lower id.
				if (candidate.score < PAIR_THRESHOLD || candidate.personId < person.id) continue;
				const other = await ctx.db
					.selectFrom("person")
					.select("status")
					.where("id", "=", candidate.personId)
					.executeTakeFirst();
				if (other?.status !== "active") continue;
				const { asked } = await askReviewItem(ctx.db, at, {
					kind: "duplicate_person",
					subjectKey: reviewSubject.duplicatePair(person.id, candidate.personId),
					personId: person.id,
					payload: {
						scope: "pair",
						personIds: [person.id, candidate.personId],
						reasons: candidate.reasons,
						faceSimilarity: candidate.faceSimilarity,
					},
				});
				if (asked) opened += 1;
			}
		}
	}
	return { scanned: people.length, opened };
}

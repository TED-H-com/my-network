import { type Bilingual, isEmptyBilingual, matchKey } from "../../shared/bilingual.ts";
import type { DraftIdentity } from "../../shared/extraction.ts";
import type { TitleHistoryPayload } from "../../shared/review.ts";
import type { Queryable } from "../db/schema.ts";
import { draftOf } from "./card-draft.ts";

function clashes(a: string, b: string): boolean {
	const keyA = matchKey(a);
	const keyB = matchKey(b);
	return keyA !== "" && keyB !== "" && keyA !== keyB;
}

export function agrees(a: string, b: string): boolean {
	const keyA = matchKey(a);
	return keyA !== "" && keyA === matchKey(b);
}

/** Both values contradict each other on a script that both of them have. */
export function bilingualClashes(a: Bilingual, b: Bilingual): boolean {
	return clashes(a.local, b.local) || clashes(a.latin, b.latin);
}

/** Same text in at least one script, and no contradiction in the other. */
export function bilingualMatches(a: Bilingual, b: Bilingual): boolean {
	return (agrees(a.local, b.local) || agrees(a.latin, b.latin)) && !bilingualClashes(a, b);
}

export const trimmed = (value: Bilingual): Bilingual => ({
	local: value.local.trim(),
	latin: value.latin.trim(),
});

export function printedTitles(block: DraftIdentity) {
	return block.titles.map(trimmed).filter((title) => !isEmptyBilingual(title));
}

export async function otherCardDate(tx: Queryable, identityId: string, cardId: string) {
	const otherDates = await tx
		.selectFrom("card_identity")
		.innerJoin("card", "card.id", "card_identity.card_id")
		.select(["card.received_date", "card.id"])
		.where("card_identity.identity_id", "=", identityId)
		.where("card.id", "!=", cardId)
		.where("card.received_date", "is not", null)
		.orderBy("card.received_date", "desc")
		.orderBy("card.id")
		.limit(1)
		.executeTakeFirst();
	return { otherCardsLatestDate: otherDates?.received_date ?? null, otherCardId: otherDates?.id };
}

type Titles = TitleHistoryPayload["added"];

/** Reserve this confirmation's own rows first. An edited addition cannot
 * stand in for another printed title or become a target on the stored side. */
function titleSides(
	payload: TitleHistoryPayload,
	current: Titles,
	block: DraftIdentity | undefined,
) {
	const printed = block ? printedTitles(block) : payload.added.map((ref) => ref.title);
	// Confirmation takes the first available match. For identical printed
	// lines the additions are therefore the last occurrences, in draft order.
	const slots = new Map<number, string>();
	for (const ref of payload.added.toReversed()) {
		const index = printed.findLastIndex(
			(title, i) =>
				!slots.has(i) && title.local === ref.title.local && title.latin === ref.title.latin,
		);
		slots.set(index, ref.id);
	}
	const protectedRows = new Set(payload.added.map((ref) => ref.id));
	const remaining = new Set(current.filter((row) => !protectedRows.has(row.id)));
	const added: Titles = [];
	for (const [index, title] of printed.entries()) {
		const addition = current.find((row) => row.id === slots.get(index));
		if (addition && bilingualMatches(addition.title, title)) {
			protectedRows.delete(addition.id);
			added.push(addition);
			continue;
		}
		// Without the original block, only the saved differences are known.
		const match = block && [...remaining].find((row) => bilingualMatches(row.title, title));
		if (match) remaining.delete(match);
		else added.push({ id: "", title });
	}
	const notOnCard: TitleHistoryPayload["notOnCard"] = [];
	for (const row of current) {
		if (protectedRows.has(row.id)) {
			// No write target, but retain provenance for erasing an answered comparison.
			notOnCard.push({ id: "", title: row.title, sourceId: row.id });
		} else if (
			remaining.has(row) &&
			(block || payload.notOnCard.some((ref) => ref.id === row.id))
		) {
			notOnCard.push(row);
		}
	}
	return { added, notOnCard };
}

/** Read the target, all current titles and the most recent other card in the
 * caller's snapshot. A missing target stays visible as stored until answered. */
export async function titleComparison(
	db: Queryable,
	personId: string | null,
	cardId: string | null,
	payload: TitleHistoryPayload,
) {
	const role = await db
		.selectFrom("person")
		.leftJoin("identity", (join) =>
			join.onRef("identity.person_id", "=", "person.id").on("identity.id", "=", payload.identityId),
		)
		.leftJoin("organization", "organization.id", "identity.organization_id")
		.leftJoin("card_identity", (join) =>
			join
				.onRef("card_identity.identity_id", "=", "identity.id")
				.on("card_identity.card_id", "=", cardId ?? ""),
		)
		.leftJoin("card", "card.id", "card_identity.card_id")
		.select([
			"person.id as personId",
			"identity.id as roleId",
			"identity.department_local",
			"identity.department_latin",
			"organization.name_local",
			"organization.name_latin",
			"card_identity.card_id as cardId",
			"card.draft_json",
			"card.received_date",
		])
		.where("person.id", "=", personId ?? "")
		.executeTakeFirst();
	if (!role) return "person_gone";
	if (!role.roleId) return "role_gone";
	if (!role.cardId) return "card_link_removed";
	const titles = await db
		.selectFrom("identity_title")
		.select(["id", "title_local", "title_latin"])
		.where("identity_id", "=", role.roleId)
		.where("is_current", "=", 1)
		.orderBy("sort_order")
		.orderBy("id")
		.execute();
	const current = titles.map((t) => ({
		id: t.id,
		title: { local: t.title_local, latin: t.title_latin },
	}));
	const blockId = payload.blockIdentityId ?? payload.identityId;
	const block = draftOf(role).identities.find((item) => item.identityId === blockId);
	const stored = { local: role.department_local ?? "", latin: role.department_latin ?? "" };
	const card = payload.department?.card;
	const comparison: TitleHistoryPayload = {
		...payload,
		organization: { local: role.name_local ?? "", latin: role.name_latin ?? "" },
		department: card && bilingualClashes(stored, card) ? { stored, card } : null,
		...titleSides(payload, current, block),
		cardReceivedDate: role.received_date,
		...(await otherCardDate(db, role.roleId, role.cardId)),
	};
	return { personId: role.personId, comparison };
}

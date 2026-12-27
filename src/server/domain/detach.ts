import type { ContactEdit, PersonEdit } from "../../shared/edit.ts";
import type { CardTable, PersonTable, Tx } from "../db/schema.ts";

/** With removeAdded off we still unlink the card, but keep all the details it supplied. */
export async function loadCardAdditions(
	tx: Tx,
	personId: string,
	cardId: string,
	removeAdded: boolean,
) {
	const sourced = async (table: "identity" | "contact_point") =>
		new Set(
			(
				await tx
					.selectFrom(table)
					.select("id")
					.where("person_id", "=", personId)
					.where("source_card_id", "=", cardId)
					.execute()
			).map((row) => row.id),
		);
	const addedIdentities = removeAdded ? await sourced("identity") : new Set<string>();
	const addedContacts = removeAdded ? await sourced("contact_point") : new Set<string>();
	const addedTitles = removeAdded
		? new Set(
				(
					await tx
						.selectFrom("identity_title")
						.innerJoin("identity", "identity.id", "identity_title.identity_id")
						.select("identity_title.id as id")
						.where("identity.person_id", "=", personId)
						.where("identity_title.source_card_id", "=", cardId)
						.execute()
				).map((row) => row.id),
			)
		: new Set<string>();
	return { removeAdded, addedIdentities, addedContacts, addedTitles };
}

type CardAdditions = Awaited<ReturnType<typeof loadCardAdditions>>;

/** A role supplied by this card survives if it still has a title, contact or another card. */
function editWithoutCard(
	snapshot: PersonEdit,
	cardId: string,
	{ addedIdentities, addedContacts, addedTitles }: CardAdditions,
	ownFaces: ReadonlySet<string>,
): PersonEdit {
	const keepContact = (contact: ContactEdit) =>
		contact.id === null || !addedContacts.has(contact.id);

	return {
		...snapshot,
		avatarFaceId:
			snapshot.avatarFaceId !== null && ownFaces.has(snapshot.avatarFaceId)
				? null
				: snapshot.avatarFaceId,
		contacts: snapshot.contacts.filter(keepContact),
		identities: snapshot.identities
			.map((identity) => ({
				...identity,
				cardIds: identity.cardIds.filter((id) => id !== cardId),
				titles: identity.titles.filter((title) => title.id === null || !addedTitles.has(title.id)),
				contacts: identity.contacts.filter(keepContact),
			}))
			.filter(
				(identity) =>
					identity.id === null ||
					!addedIdentities.has(identity.id) ||
					identity.titles.length > 0 ||
					identity.contacts.length > 0 ||
					identity.cardIds.length > 0,
			),
	};
}

/** Decide whether the person can be removed before releasing any links. */
export async function personAfterDetach(
	tx: Tx,
	cardId: string,
	{
		personId,
		person,
		card,
		snapshot,
	}: { personId: string; person: PersonTable; card: CardTable; snapshot: PersonEdit },
	added: CardAdditions,
	ownFaces: ReadonlySet<string>,
) {
	const edit = editWithoutCard(snapshot, cardId, added, ownFaces);
	const otherCards = await tx
		.selectFrom("card")
		.select("id")
		.where("person_id", "=", personId)
		.where("id", "!=", cardId)
		.limit(1)
		.executeTakeFirst();
	const otherFaces = await tx
		.selectFrom("face")
		.select("id")
		.where("person_id", "=", personId)
		.execute();
	// A person made by this very confirmation, with nothing left that came from anywhere else.
	const onlyFromThisCard =
		added.removeAdded &&
		person.created_at === card.confirmed_at &&
		person.updated_at === card.confirmed_at &&
		otherCards === undefined &&
		otherFaces.every((face) => ownFaces.has(face.id)) &&
		edit.identities.length === 0 &&
		edit.contacts.length === 0;
	return { edit, onlyFromThisCard };
}

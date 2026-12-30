import { matchKey } from "../../shared/bilingual.ts";
import type { PersonEdit } from "../../shared/edit.ts";
import { cardDraftSchema } from "../../shared/extraction.ts";
import { boxSchema, pointSchema } from "../../shared/geometry.ts";
import type {
	Contact,
	Face,
	Identity,
	PersonCard,
	PersonDetail,
	PersonPhoto,
	PersonSummary,
	PersonTag,
	Tag,
	Title,
} from "../../shared/model.ts";
import { isTaxId } from "../../shared/tax-id.ts";
import type {
	CardIdentityTable,
	ContactPointTable,
	FaceTable,
	IdentityTable,
	IdentityTitleTable,
	OrganizationTable,
	PersonTable,
	Queryable,
} from "../db/schema.ts";
import { byId } from "../db/search-fold.ts";
import { chunk, groupBy, inChunks } from "../db/util.ts";
import { nextUpdatedAt } from "./edit-version.ts";

type OrgName = Pick<OrganizationTable, "id" | "name_local" | "name_latin" | "kind">;

function toContact(row: ContactPointTable): Contact {
	return {
		id: row.id,
		identityId: row.identity_id,
		kind: row.kind,
		label: row.label,
		value: row.value,
		valueLatin: row.value_latin,
		normalized: row.normalized,
		extension: row.extension,
		isPrimary: row.is_primary === 1,
		status: row.status,
		sourceCardId: row.source_card_id,
	};
}

export function toTitle(row: IdentityTitleTable): Title {
	return {
		id: row.id,
		title: { local: row.title_local, latin: row.title_latin },
		isCurrent: row.is_current === 1,
		sourceCardId: row.source_card_id,
	};
}

export function toFace(row: Omit<FaceTable, "embedding">): Face {
	const box = boxSchema.safeParse(JSON.parse(row.box_json));
	const landmarks = pointSchema.array().safeParse(JSON.parse(row.landmarks_json));
	return {
		id: row.id,
		source: row.person_photo_id !== null ? "person_photo" : "card_image",
		personPhotoId: row.person_photo_id,
		cardImageId: row.card_image_id,
		box: box.success ? box.data : { x: 0, y: 0, width: 1, height: 1 },
		landmarks: landmarks.success ? landmarks.data : [],
		score: row.score,
		cropSha: row.crop_sha,
		personId: row.person_id,
	};
}

const FACE_COLUMNS = [
	"id",
	"person_photo_id",
	"card_image_id",
	"box_json",
	"landmarks_json",
	"score",
	"model",
	"crop_sha",
	"person_id",
	"assigned_at",
	"created_at",
] as const;

/** Faces without their embeddings, which are large and only needed for matching. */
export function selectFaces(db: Queryable) {
	return db.selectFrom("face").select(FACE_COLUMNS);
}

/** Older installations may have a choice whose face has moved or disappeared. */
function confirmedAvatar(
	personId: string,
	faceId: string | null,
	faces: readonly Pick<FaceTable, "id" | "person_id">[],
) {
	return faces.find((face) => face.id === faceId && face.person_id === personId)?.id ?? null;
}

export async function loadConfirmedAvatar(db: Queryable, personId: string, faceId: string | null) {
	if (faceId === null) return null;
	const faces = await db
		.selectFrom("face")
		.select(["id", "person_id"])
		.where("id", "=", faceId)
		.execute();
	return confirmedAvatar(personId, faceId, faces);
}

/** Portrait photos before printed portraits, then the most confident first. */
const byFaceQuality = (
	a: Pick<FaceTable, "person_photo_id" | "score" | "id">,
	b: Pick<FaceTable, "person_photo_id" | "score" | "id">,
): number =>
	Number(b.person_photo_id !== null) - Number(a.person_photo_id !== null) ||
	b.score - a.score ||
	(a.id < b.id ? -1 : 1);

/** Primary first, then current roles, then past ones, each group in the owner's order. */
function compareIdentities(a: IdentityTable, b: IdentityTable): number {
	return (
		b.is_primary - a.is_primary ||
		b.is_current - a.is_current ||
		a.sort_order - b.sort_order ||
		(a.id < b.id ? -1 : 1)
	);
}

const byOrder = <T extends { sort_order: number; id: string }>(a: T, b: T): number =>
	a.sort_order - b.sort_order || (a.id < b.id ? -1 : 1);

/**
 * The avatar of each person: the face the owner picked, else the most confident confirmed face
 * from a portrait photo, else one from a card that prints a portrait.
 */
async function loadAvatars(
	db: Queryable,
	people: readonly Pick<PersonTable, "id" | "avatar_face_id">[],
): Promise<Map<string, string>> {
	const ids = people.map((person) => person.id);
	const faces = await inChunks(ids, (part) =>
		db
			.selectFrom("face")
			.select(["id", "person_id", "crop_sha", "score", "person_photo_id"])
			.where("person_id", "in", part)
			.where("crop_sha", "is not", null)
			.execute(),
	);
	const byPerson = groupBy(faces, (face) => face.person_id ?? "");
	const avatars = new Map<string, string>();
	for (const person of people) {
		const candidates = byPerson.get(person.id) ?? [];
		const chosen =
			candidates.find((face) => face.id === person.avatar_face_id) ??
			[...candidates].sort(byFaceQuality)[0];
		if (chosen?.crop_sha != null) avatars.set(person.id, chosen.crop_sha);
	}
	return avatars;
}

async function loadTags(db: Queryable, personIds: readonly string[]) {
	return inChunks(personIds, (part) =>
		db
			.selectFrom("person_tag")
			.innerJoin("tag", "tag.id", "person_tag.tag_id")
			.select([
				"person_tag.person_id as person_id",
				"person_tag.source as source",
				"tag.id as id",
				"tag.name as name",
				"tag.category as category",
			])
			.where("person_tag.person_id", "in", part)
			.orderBy("tag.category")
			.orderBy("tag.name")
			.execute(),
	);
}

async function loadOrganizations(
	db: Queryable,
	identities: readonly IdentityTable[],
): Promise<Map<string, OrgName>> {
	const orgIds = identities
		.map((identity) => identity.organization_id)
		.filter((id): id is string => id !== null);
	const rows = await inChunks(orgIds, (part) =>
		db
			.selectFrom("organization")
			.select(["id", "name_local", "name_latin", "kind"])
			.where("id", "in", part)
			.execute(),
	);
	return new Map(rows.map((row) => [row.id, row]));
}

export function personFields(
	person: PersonTable,
	identities: readonly IdentityTable[],
	orgs: ReadonlyMap<string, OrgName>,
	titlesByIdentity: ReadonlyMap<string, IdentityTitleTable[]>,
	contacts: readonly ContactPointTable[],
	tags: PersonTag[],
	cardsByIdentity: ReadonlyMap<string, CardIdentityTable[]>,
	avatarSha: string | null = null,
) {
	const personContacts = [...contacts].sort(byOrder);
	const personIdentities: Identity[] = [...identities].sort(compareIdentities).map((identity) => {
		const org = identity.organization_id === null ? undefined : orgs.get(identity.organization_id);
		return {
			id: identity.id,
			sortOrder: identity.sort_order,
			organization:
				org === undefined
					? null
					: {
							id: org.id,
							name: { local: org.name_local, latin: org.name_latin },
							kind: org.kind,
						},
			department: { local: identity.department_local, latin: identity.department_latin },
			isPrimary: identity.is_primary === 1,
			isCurrent: identity.is_current === 1,
			startDate: identity.start_date,
			endDate: identity.end_date,
			note: identity.note,
			titles: [...(titlesByIdentity.get(identity.id) ?? [])].sort(byOrder).map(toTitle),
			contacts: personContacts.filter((row) => row.identity_id === identity.id).map(toContact),
			cardIds: (cardsByIdentity.get(identity.id) ?? [])
				.map((link) => link.card_id)
				.sort()
				.reverse(),
		};
	});

	return {
		name: { local: person.name_local, latin: person.name_latin },
		// Keep old detail records compact for JSON. The API schema and edit snapshots
		// supply the empty bilingual pairs even when all four columns are blank.
		...(person.family_local || person.given_local || person.family_latin || person.given_latin
			? storedNameParts(person)
			: {}),
		reading: person.name_reading,
		nickname: person.nickname,
		isSelf: person.is_self === 1,
		status: person.status,
		note: person.note,
		lastContactedDate: person.last_contacted_date,
		nextFollowupDate: person.next_followup_date,
		nextFollowupNote: person.next_followup_note,
		avatarSha,
		avatarFaceId: person.avatar_face_id,
		identities: personIdentities,
		contacts: personContacts.filter((row) => row.identity_id === null).map(toContact),
		tags,
	};
}

/** Load the rows shared by the whole batch, then the images and faces for those rows. */
async function loadDetailRows(db: Queryable, people: readonly PersonTable[]) {
	const personIds = people.map((person) => person.id);

	const identities = await inChunks(personIds, (part) =>
		db.selectFrom("identity").selectAll().where("person_id", "in", part).execute(),
	);
	const identityIds = identities.map((identity) => identity.id);
	const [orgs, titles, contacts, tags, cards, photos, cardLinks, avatars] = await Promise.all([
		loadOrganizations(db, identities),
		inChunks(identityIds, (part) =>
			db.selectFrom("identity_title").selectAll().where("identity_id", "in", part).execute(),
		),
		inChunks(personIds, (part) =>
			db.selectFrom("contact_point").selectAll().where("person_id", "in", part).execute(),
		),
		loadTags(db, personIds),
		inChunks(personIds, (part) =>
			db
				.selectFrom("card")
				.selectAll()
				.where("person_id", "in", part)
				.where("status", "=", "confirmed")
				.orderBy("id", "desc")
				.execute(),
		),
		inChunks(personIds, (part) =>
			db
				.selectFrom("person_photo")
				.selectAll()
				.where("person_id", "in", part)
				.orderBy("id", "desc")
				.execute(),
		),
		inChunks(identityIds, (part) =>
			db.selectFrom("card_identity").selectAll().where("identity_id", "in", part).execute(),
		),
		loadAvatars(db, people),
	]);

	const { images, photoFaces, ownFaces } = await loadDetailImages(
		db,
		personIds,
		cards.map((card) => card.id),
		photos.map((photo) => photo.id),
	);
	return {
		orgs,
		avatars,
		identitiesByPerson: groupBy(identities, (row) => row.person_id),
		titlesByIdentity: groupBy(titles, (row) => row.identity_id),
		contactsByPerson: groupBy(contacts, (row) => row.person_id),
		tagsByPerson: groupBy(tags, (row) => row.person_id),
		cardsByPerson: groupBy(cards, (row) => row.person_id ?? ""),
		photosByPerson: groupBy(photos, (row) => row.person_id ?? ""),
		imagesByCard: groupBy(images, (row) => row.card_id),
		facesByPhoto: groupBy(photoFaces, (row) => row.person_photo_id ?? ""),
		facesByPerson: groupBy(ownFaces, (row) => row.person_id ?? ""),
		cardsByIdentity: groupBy(cardLinks, (row) => row.identity_id),
		identitiesByCard: groupBy(cardLinks, (row) => row.card_id),
	};
}

async function loadDetailImages(
	db: Queryable,
	personIds: readonly string[],
	cardIds: readonly string[],
	photoIds: readonly string[],
) {
	const [images, photoFaces, ownFaces] = await Promise.all([
		inChunks(cardIds, (part) =>
			db.selectFrom("card_image").selectAll().where("card_id", "in", part).execute(),
		),
		// In the order they were found. A database hands rows over in whatever order suits it, and
		// Postgres in another one as soon as one of these faces has been given to somebody.
		inChunks(photoIds, (part) =>
			selectFaces(db).where("person_photo_id", "in", part).orderBy("id").execute(),
		),
		inChunks(personIds, (part) => selectFaces(db).where("person_id", "in", part).execute()),
	]);
	return { images, photoFaces, ownFaces };
}

type DetailRows = Awaited<ReturnType<typeof loadDetailRows>>;

function personCards(
	personId: string,
	{ cardsByPerson, identitiesByCard, imagesByCard }: DetailRows,
): PersonCard[] {
	return (cardsByPerson.get(personId) ?? []).map((card) => ({
		id: card.id,
		receivedDate: card.received_date,
		occasion: card.occasion,
		introducerText: card.introducer_text,
		introducerPersonId: card.introducer_person_id,
		note: card.note,
		identityIds: (identitiesByCard.get(card.id) ?? []).map((link) => link.identity_id).sort(),
		images: [...(imagesByCard.get(card.id) ?? [])]
			.sort((a, b) => (a.side === b.side ? 0 : a.side === "front" ? -1 : 1))
			.map((image) => ({
				id: image.id,
				side: image.side,
				displaySha: image.cropped_sha ?? image.original_sha,
				thumbSha: image.thumb_sha,
			})),
		createdAt: card.created_at,
	}));
}

function personPhotos(
	personId: string,
	{ photosByPerson, facesByPhoto }: DetailRows,
): PersonPhoto[] {
	return (photosByPerson.get(personId) ?? []).map((photo) => ({
		id: photo.id,
		personId: photo.person_id,
		cardId: photo.card_id,
		originalSha: photo.original_sha,
		thumbSha: photo.thumb_sha,
		width: photo.width,
		height: photo.height,
		createdAt: photo.created_at,
		faces: (facesByPhoto.get(photo.id) ?? []).map(toFace),
	}));
}

export function storedNameParts(person: PersonTable) {
	return {
		familyName: { local: person.family_local, latin: person.family_latin },
		givenName: { local: person.given_local, latin: person.given_latin },
	};
}

function personDetail(person: PersonTable, rows: DetailRows) {
	const {
		identitiesByPerson,
		orgs,
		titlesByIdentity,
		contactsByPerson,
		tagsByPerson,
		cardsByIdentity,
		avatars,
		facesByPerson,
	} = rows;
	const cards = personCards(person.id, rows);
	const photos = personPhotos(person.id, rows);
	const faces = facesByPerson.get(person.id) ?? [];
	const personTags: PersonTag[] = (tagsByPerson.get(person.id) ?? []).map((tag) => ({
		id: tag.id,
		name: tag.name,
		category: tag.category,
		source: tag.source,
	}));

	return {
		id: person.id,
		...personFields(
			{ ...person, avatar_face_id: confirmedAvatar(person.id, person.avatar_face_id, faces) },
			identitiesByPerson.get(person.id) ?? [],
			orgs,
			titlesByIdentity,
			contactsByPerson.get(person.id) ?? [],
			personTags,
			cardsByIdentity,
			avatars.get(person.id) ?? null,
		),
		cards,
		photos,
		faces: [...faces].sort(byFaceQuality).map(toFace),
		createdAt: person.created_at,
		updatedAt: person.updated_at,
	};
}

function readPeople(db: Queryable, ids: readonly string[]) {
	return inChunks(ids, (part) =>
		db.selectFrom("person").selectAll().where("id", "in", part).execute(),
	);
}

/** Complete read models for the given people, in the order of `ids`. Unknown ids are skipped. */
export async function loadPersonDetails(
	db: Queryable,
	ids: readonly string[],
): Promise<PersonDetail[]> {
	const people = await readPeople(db, ids);
	if (people.length === 0) return [];
	const rows = await loadDetailRows(db, people);
	const details = new Map<string, PersonDetail>();
	for (const person of people) details.set(person.id, personDetail(person, rows));

	return ids
		.map((id) => details.get(id))
		.filter((detail): detail is PersonDetail => detail !== undefined);
}

/** List rows for the given people, in the order of `ids`. Unknown ids are skipped. */
export async function loadPersonSummaries(
	db: Queryable,
	ids: readonly string[],
): Promise<PersonSummary[]> {
	if (ids.length === 0) return [];
	const people = await inChunks(ids, (part) =>
		db.selectFrom("person").selectAll().where("id", "in", part).execute(),
	);
	const personIds = people.map((person) => person.id);
	const identities = await inChunks(personIds, (part) =>
		db.selectFrom("identity").selectAll().where("person_id", "in", part).execute(),
	);
	const identitiesByPerson = groupBy(identities, (row) => row.person_id);

	// Only the identity shown in the one-line subtitle needs its titles.
	const headlineIdentities = new Map<string, IdentityTable>();
	for (const [personId, rows] of identitiesByPerson) {
		const first = [...rows].sort(compareIdentities)[0];
		if (first !== undefined) headlineIdentities.set(personId, first);
	}
	const headlineIds = [...headlineIdentities.values()].map((identity) => identity.id);

	const [orgs, titles, tags, cardCounts, avatars] = await Promise.all([
		loadOrganizations(db, [...headlineIdentities.values()]),
		inChunks(headlineIds, (part) =>
			db.selectFrom("identity_title").selectAll().where("identity_id", "in", part).execute(),
		),
		loadTags(db, personIds),
		inChunks(personIds, (part) =>
			db
				.selectFrom("card")
				.select(["person_id", (eb) => eb.fn.countAll<number>().as("count")])
				.where("person_id", "in", part)
				.where("status", "!=", "archived")
				.groupBy("person_id")
				.execute(),
		),
		loadAvatars(db, people),
	]);
	const titlesByIdentity = groupBy(titles, (row) => row.identity_id);
	const tagsByPerson = groupBy(tags, (row) => row.person_id);
	const cardCountByPerson = new Map(cardCounts.map((row) => [row.person_id, Number(row.count)]));

	const summaries = new Map<string, PersonSummary>();
	for (const person of people) {
		const headline = headlineIdentities.get(person.id);
		const org = headline?.organization_id == null ? undefined : orgs.get(headline.organization_id);
		const headlineTitles =
			headline === undefined ? [] : [...(titlesByIdentity.get(headline.id) ?? [])].sort(byOrder);
		const title = headlineTitles.find((row) => row.is_current === 1) ?? headlineTitles[0];
		const personTags: Tag[] = (tagsByPerson.get(person.id) ?? []).map((tag) => ({
			id: tag.id,
			name: tag.name,
			category: tag.category,
		}));
		summaries.set(person.id, {
			id: person.id,
			name: { local: person.name_local, latin: person.name_latin },
			nickname: person.nickname,
			isSelf: person.is_self === 1,
			status: person.status,
			avatarSha: avatars.get(person.id) ?? null,
			headline:
				headline === undefined
					? null
					: {
							organization: { local: org?.name_local ?? "", latin: org?.name_latin ?? "" },
							title: { local: title?.title_local ?? "", latin: title?.title_latin ?? "" },
						},
			identityCount: identitiesByPerson.get(person.id)?.length ?? 0,
			cardCount: cardCountByPerson.get(person.id) ?? 0,
			tags: personTags,
			lastContactedDate: person.last_contacted_date,
			nextFollowupDate: person.next_followup_date,
			updatedAt: person.updated_at,
		});
	}
	return ids
		.map((id) => summaries.get(id))
		.filter((summary): summary is PersonSummary => summary !== undefined);
}

/** The stored state of a person as an edit document, with ids. Null when the person is unknown. */
export async function snapshotPersonEdit(
	db: Queryable,
	personId: string,
): Promise<PersonEdit | null> {
	const person = await db
		.selectFrom("person")
		.selectAll()
		.where("id", "=", personId)
		.executeTakeFirst();
	if (person === undefined) return null;
	person.avatar_face_id = await loadConfirmedAvatar(db, personId, person.avatar_face_id);
	const identities = await db
		.selectFrom("identity")
		.selectAll()
		.where("person_id", "=", personId)
		.execute();
	const identityIds = identities.map((identity) => identity.id);
	const [orgs, titles, contacts, tags, cardLinks] = await Promise.all([
		loadOrganizations(db, identities),
		inChunks(identityIds, (part) =>
			db.selectFrom("identity_title").selectAll().where("identity_id", "in", part).execute(),
		),
		db.selectFrom("contact_point").selectAll().where("person_id", "=", personId).execute(),
		loadTags(db, [personId]),
		inChunks(identityIds, (part) =>
			db.selectFrom("card_identity").selectAll().where("identity_id", "in", part).execute(),
		),
	]);
	return snapshotFromRows(person, identities, orgs, titles, contacts, tags, cardLinks);
}

export function snapshotFromRows(
	person: PersonTable,
	identities: readonly IdentityTable[],
	orgs: ReadonlyMap<string, OrgName>,
	titles: readonly IdentityTitleTable[],
	contacts: readonly ContactPointTable[],
	tags: readonly PersonTag[],
	cardLinks: readonly CardIdentityTable[],
): PersonEdit {
	const titlesByIdentity = groupBy(titles, (row) => row.identity_id);
	const cardsByIdentity = groupBy(cardLinks, (row) => row.identity_id);
	const sortedContacts = [...contacts].sort(byOrder);
	const contactEdit = (row: ContactPointTable) => ({
		id: row.id,
		kind: row.kind,
		label: row.label,
		value: row.value,
		valueLatin: row.value_latin,
		extension: row.extension,
		isPrimary: row.is_primary === 1,
		status: row.status,
	});

	return {
		name: { local: person.name_local, latin: person.name_latin },
		...storedNameParts(person),
		reading: person.name_reading,
		nickname: person.nickname,
		note: person.note,
		isSelf: person.is_self === 1,
		lastContactedDate: person.last_contacted_date,
		nextFollowupDate: person.next_followup_date,
		nextFollowupNote: person.next_followup_note,
		avatarFaceId: person.avatar_face_id,
		identities: [...identities].sort(byOrder).map((identity) => {
			const org =
				identity.organization_id === null ? undefined : orgs.get(identity.organization_id);
			return {
				id: identity.id,
				organizationId: identity.organization_id,
				organization: { local: org?.name_local ?? "", latin: org?.name_latin ?? "" },
				organizationKind: org?.kind ?? "other",
				department: { local: identity.department_local, latin: identity.department_latin },
				isPrimary: identity.is_primary === 1,
				isCurrent: identity.is_current === 1,
				startDate: identity.start_date,
				endDate: identity.end_date,
				note: identity.note,
				titles: [...(titlesByIdentity.get(identity.id) ?? [])].sort(byOrder).map((title) => ({
					id: title.id,
					title: { local: title.title_local, latin: title.title_latin },
					isCurrent: title.is_current === 1,
				})),
				contacts: sortedContacts.filter((row) => row.identity_id === identity.id).map(contactEdit),
				cardIds: (cardsByIdentity.get(identity.id) ?? []).map((link) => link.card_id).sort(),
			};
		}),
		contacts: sortedContacts.filter((row) => row.identity_id === null).map(contactEdit),
		tags: tags.map((tag) => ({ name: tag.name, category: tag.category, source: tag.source })),
	};
}

/** One folded piece per line, so a query cannot match across unrelated fields. */
export function personSearchText(
	detail: ReturnType<typeof personFields> & { cards: PersonCard[] },
	cards: readonly { draft_json: string | null }[],
): string {
	const pieces: string[] = [
		detail.name.local,
		detail.name.latin,
		detail.reading,
		detail.nickname,
		detail.note,
		detail.nextFollowupNote,
	];
	const addContact = (contact: Contact) => {
		pieces.push(contact.value, contact.valueLatin, contact.normalized, contact.label);
	};
	for (const identity of detail.identities) {
		pieces.push(
			identity.organization?.name.local ?? "",
			identity.organization?.name.latin ?? "",
			identity.department.local,
			identity.department.latin,
			identity.note,
		);
		for (const title of identity.titles) pieces.push(title.title.local, title.title.latin);
		identity.contacts.forEach(addContact);
	}
	detail.contacts.forEach(addContact);
	for (const tag of detail.tags) pieces.push(tag.name);
	for (const card of detail.cards) pieces.push(card.occasion, card.introducerText, card.note);
	for (const card of cards) {
		if (card.draft_json === null) continue;
		const draft = cardDraftSchema.safeParse(JSON.parse(card.draft_json));
		if (draft.success) {
			for (const line of draft.data.otherText) pieces.push(line);
			for (const role of draft.data.identities)
				for (const contact of role.contacts) if (isTaxId(contact)) pieces.push(contact.value);
		}
	}

	return [...new Set(pieces.map(matchKey).filter((piece) => piece !== ""))].join("\n");
}

/** Read the same fields in batches during an upgrade and after a single edit. */
export async function personSearchRows(db: Queryable, ids: readonly string[]) {
	const people = await readPeople(db, ids);
	if (!people.length) return [];
	const rows = await loadDetailRows(db, people);
	const cards = await inChunks(ids, (part) =>
		db
			.selectFrom("card")
			.select(["person_id", "draft_json"])
			.where("person_id", "in", part)
			.where("status", "!=", "archived")
			.orderBy("id")
			.execute(),
	);
	const byPerson = groupBy(cards, (card) => card.person_id);
	return people.map((person) => {
		const detail = personDetail(person, rows);
		return {
			id: detail.id,
			name: detail.name,
			updatedAt: detail.updatedAt,
			previous: person.search_text,
			previousKeys: { local: person.name_key_local, latin: person.name_key_latin },
			search_text: personSearchText(detail, byPerson.get(detail.id) ?? []),
		};
	});
}

export async function refreshPersonSearch(db: Queryable, personId: string): Promise<void> {
	const [row] = await personSearchRows(db, [personId]);
	if (!row) return;
	await db
		.updateTable("person")
		.set({ search_text: row.search_text })
		.where("id", "=", personId)
		.execute();
}

/** Refresh search for everyone listed. Only advance versions for changed edit documents. */
export async function refreshPeople(
	db: Queryable,
	at: string,
	ids: readonly string[],
	changed?: ReadonlySet<string>,
) {
	for (const part of chunk([...new Set(ids)])) {
		const rows = await personSearchRows(db, part);
		const updates = rows.filter(
			(row) => !changed || changed.has(row.id) || row.previous !== row.search_text,
		);
		// Two CASE expressions and the IN list bind five parameters per member.
		for (const batch of chunk(updates, 180)) {
			await db
				.updateTable("person")
				.set({
					search_text: byId(batch, (row) => row.search_text),
					updated_at: byId(batch, (row) =>
						changed && !changed.has(row.id) ? row.updatedAt : nextUpdatedAt(at, row.updatedAt),
					),
				})
				.where(
					"id",
					"in",
					batch.map((row) => row.id),
				)
				.execute();
		}
	}
}

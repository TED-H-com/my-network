import type { Dashboard, Followup, PersonList } from "../../../shared/api.ts";
import { bilingual } from "../../../shared/bilingual.ts";
import { notFound } from "../../../shared/errors.ts";
import type {
	Contact,
	Identity,
	OrganizationDetail,
	PersonDetail,
	PersonSummary,
	Title,
} from "../../../shared/model.ts";

export const DEFAULT_LIMIT = 20;
export const MAX_LIMIT = 50;

interface Page {
	limit: number;
	cursor?: string | undefined;
}

export function pageOf<T>(items: readonly T[], { limit, cursor }: Page) {
	const start = Number(cursor ?? 0);
	const end = start + limit;
	return {
		items: items.slice(start, end),
		nextCursor: end < items.length ? String(end) : null,
		total: items.length,
	};
}

// Use explicit fields so that adding a photo or a private field to a read model cannot expose it.
function summary(person: PersonSummary) {
	const { id, name, nickname, headline, tags, nextFollowupDate, lastContactedDate } = person;
	return {
		id,
		name,
		nickname,
		headline,
		tags: tags.slice(0, DEFAULT_LIMIT),
		tagCount: tags.length,
		nextFollowupDate,
		lastContactedDate,
	};
}

export function peoplePage({ items, nextCursor, total }: PersonList) {
	return { items: items.map(summary), nextCursor, total };
}

function contact({ kind, label, value, valueLatin, extension, isPrimary, status }: Contact) {
	return { kind, label, value, valueLatin, extension, isPrimary, status };
}

function title({ title, isCurrent }: Title) {
	return { title, isCurrent };
}

function roleDetail(role: Identity, page: Page) {
	const { id, organization, department, isPrimary, isCurrent, startDate, endDate, note } = role;
	const contacts = pageOf(role.contacts, page);
	const titles = pageOf(role.titles, page);
	return {
		id,
		organization,
		department,
		isPrimary,
		isCurrent,
		startDate,
		endDate,
		note,
		titles: titles.items.map(title),
		contacts: contacts.items.map(contact),
		nextCursor: titles.nextCursor ?? contacts.nextCursor,
	};
}

export function contactDetail(person: PersonDetail, page: Page & { roleId?: string | undefined }) {
	const {
		id,
		name,
		reading,
		familyName = bilingual(),
		givenName = bilingual(),
		nickname,
		status,
		note,
		lastContactedDate,
		nextFollowupDate,
		nextFollowupNote,
	} = person;
	if (page.roleId !== undefined) {
		const role = person.identities.find((item) => item.id === page.roleId);
		if (!role) throw notFound("Role");
		return {
			id,
			name,
			familyName,
			givenName,
			updatedAt: person.updatedAt,
			role: roleDetail(role, page),
		};
	}
	// One cursor advances the parallel lists. A long role has its own cursor for titles and details.
	const roles = pageOf(person.identities, page);
	const contacts = pageOf(person.contacts, page);
	const tags = pageOf(person.tags, page);
	const cards = pageOf(person.cards, page);
	return {
		id,
		name,
		updatedAt: person.updatedAt,
		familyName,
		givenName,
		reading,
		nickname,
		status,
		note,
		lastContactedDate,
		nextFollowupDate,
		nextFollowupNote,
		roles: roles.items.map((role) => roleDetail(role, { limit: page.limit })),
		contacts: contacts.items.map(contact),
		tags: tags.items.map(({ name, category }) => ({ name, category })),
		cards: cards.items.map(
			({ receivedDate, occasion, introducerText, introducerPersonId, note }) => ({
				receivedDate,
				occasion,
				introducerText,
				introducerPersonId,
				note,
			}),
		),
		nextCursor: roles.nextCursor ?? contacts.nextCursor ?? tags.nextCursor ?? cards.nextCursor,
	};
}

export function organizationDetail(org: OrganizationDetail, page: Page) {
	const { id, name, kind, website, note, personCount } = org;
	const { items, nextCursor } = pageOf(org.members, page);
	return {
		id,
		name,
		kind,
		website,
		note,
		personCount,
		members: items.map(({ person, identityId, department, titles, isCurrent }) => ({
			person: { id: person.id, name: person.name },
			roleId: identityId,
			department,
			titles: titles.slice(0, MAX_LIMIT).map(title),
			isCurrent,
		})),
		nextCursor,
	};
}

export function dashboardView({ today, counts, review, followups, recentPeople }: Dashboard) {
	const followup = ({ person, note }: Followup) => ({ person: summary(person), note });
	return {
		today,
		counts,
		review,
		followups: {
			due: followups.due.map(followup),
			dueCount: followups.dueCount,
			upcoming: followups.upcoming.map(followup),
			upcomingCount: followups.upcomingCount,
		},
		recentPeople: recentPeople.map(summary),
	};
}

/**
 * The query keys every screen uses, so that a server event (see `events.ts`) or a mutation can
 * refresh exactly what shows the changed data. Lists start with the plural key and add their
 * filters after it (`["people", filters]`); one record uses the singular key and its id.
 */
export const queryKeys = {
	session: ["session"] as const,
	dashboard: ["dashboard"] as const,
	cards: ["cards"] as const,
	card: (id: string) => ["card", id] as const,
	people: ["people"] as const,
	person: (id: string) => ["person", id] as const,
	self: ["self"] as const,
	organizations: ["organizations"] as const,
	organization: (id: string) => ["organization", id] as const,
	tags: ["tags"] as const,
	review: ["review"] as const,
	duplicateScan: ["duplicateScan"] as const,
	/** Settings, face models, storage, tokens, sessions, the calendar feed. */
	settings: ["settings"] as const,
	googleStatus: ["settings", "google"] as const,
} as const;

export type QueryKeyRoot =
	| "session"
	| "dashboard"
	| "cards"
	| "card"
	| "people"
	| "person"
	| "self"
	| "organizations"
	| "organization"
	| "tags"
	| "review"
	| "duplicateScan"
	| "settings";

/** A Google Contacts value as the People API returns it. */
export type Fields = Record<string, unknown>;

// The contact fields My Network writes, and the name each has in a Review question.
export const reviewKeys = {
	names: "name",
	nicknames: "nickname",
	organizations: "organization",
	emailAddresses: "emails",
	phoneNumbers: "phones",
	addresses: "addresses",
	urls: "websites",
	biographies: "notes",
	memberships: "labels",
} as const;
export type Field = keyof typeof reviewKeys;
export const fieldNames = Object.keys(reviewKeys) as Field[];
export const mask = fieldNames.join(",");

import { bilingual } from "../../src/shared/bilingual.ts";
import type { Contact, Identity, PersonDetail, Title } from "../../src/shared/model.ts";

export function contact(
	kind: Contact["kind"],
	value: string,
	extra: Partial<Contact> = {},
): Contact {
	return {
		kind,
		value,
		id: `test-${kind}`,
		identityId: "a",
		label: "",
		valueLatin: "",
		normalized: "",
		extension: "",
		isPrimary: false,
		status: "active",
		sourceCardId: null,
		...extra,
	};
}

export function title(local: string, latin: string, isCurrent = true): Title {
	return { id: latin, title: bilingual(local, latin), isCurrent, sourceCardId: null };
}

export function role(extra: Partial<Identity> = {}): Identity {
	return {
		id: "a",
		organization: { id: "org-a", kind: "company", name: bilingual("範例科技", "Example Co.") },
		department: bilingual("研發", "R&D"),
		isPrimary: true,
		isCurrent: true,
		startDate: null,
		endDate: null,
		note: "",
		titles: [title("經理", "Manager")],
		contacts: [],
		cardIds: [],
		...extra,
	};
}

export function person(extra: Partial<PersonDetail> = {}): PersonDetail {
	return {
		id: "01912345-6789-7abc-8123-456789abcdef",
		name: bilingual("王大明", "David Wang"),
		nickname: "",
		reading: "",
		isSelf: false,
		status: "active",
		note: "",
		lastContactedDate: null,
		nextFollowupDate: null,
		nextFollowupNote: "",
		avatarSha: null,
		avatarFaceId: null,
		identities: [],
		contacts: [],
		tags: [],
		cards: [],
		photos: [],
		faces: [],
		createdAt: "2025-06-01T12:34:56.000Z",
		updatedAt: "2026-05-01T01:02:03.456Z",
		...extra,
	};
}

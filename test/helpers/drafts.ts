import type { Relationship } from "../../src/shared/confirm.ts";
import type { CardDraft, DraftIdentity, ExtractedContact } from "../../src/shared/extraction.ts";
import { emptyDraft } from "../../src/shared/extraction.ts";
import type { ContactKind } from "../../src/shared/vocab.ts";

/** Builders for card drafts of obviously fictional people. */

export function cardContact(
	kind: ContactKind,
	value: string,
	extra: Partial<ExtractedContact> = {},
): ExtractedContact {
	return { kind, label: "", value, valueLatin: "", extension: "", ...extra };
}

export function draftIdentity(
	organization: { local?: string; latin?: string },
	titles: Array<{ local?: string; latin?: string }>,
	extra: Partial<DraftIdentity> = {},
): DraftIdentity {
	return {
		organization: { local: organization.local ?? "", latin: organization.latin ?? "" },
		organizationKind: "company",
		department: { local: "", latin: "" },
		titles: titles.map((title) => ({ local: title.local ?? "", latin: title.latin ?? "" })),
		contacts: [],
		isPrimary: false,
		identityId: null,
		organizationId: null,
		historyDecision: null,
		...extra,
	};
}

export function draft(
	name: { local?: string; latin?: string },
	identities: DraftIdentity[],
	extra: Partial<CardDraft> = {},
): CardDraft {
	return {
		...emptyDraft(),
		person: {
			name: { local: name.local ?? "", latin: name.latin ?? "" },
			reading: "",
			nickname: "",
		},
		identities,
		...extra,
	};
}

export function relationship(extra: Partial<Relationship> = {}): Relationship {
	return {
		receivedDate: null,
		occasion: "",
		introducerText: "",
		introducerPersonId: null,
		note: "",
		...extra,
	};
}

/** 王大明's first card: chairman of a company and president of an association. */
export function wangFirstCard(): CardDraft {
	return draft(
		{ local: "王大明", latin: "David Wang" },
		[
			draftIdentity(
				{ local: "範例科技股份有限公司", latin: "Example Technology Co., Ltd." },
				[{ local: "董事長", latin: "Chairman" }, { local: "執行長" }],
				{
					isPrimary: true,
					department: { local: "董事長室", latin: "" },
					contacts: [
						cardContact("phone", "(02) 2345-6789 分機 123", { label: "TEL" }),
						cardContact("email", "david.wang@example.com"),
						cardContact("address", "台北市信義區信義路五段7號89樓", {
							valueLatin: "89F, No. 7, Sec. 5, Xinyi Rd., Xinyi Dist., Taipei City",
						}),
					],
				},
			),
			draftIdentity({ local: "台灣範例產業協會" }, [{ local: "理事長" }], {
				organizationKind: "association",
			}),
		],
		{
			sharedContacts: [cardContact("mobile", "0912-345-678")],
			tags: [
				{ name: "半導體", category: "industry" },
				{ name: "客戶", category: "relationship" },
			],
		},
	);
}

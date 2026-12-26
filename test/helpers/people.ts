import type { ContactEdit, IdentityEdit, PersonEdit } from "../../src/shared/edit.ts";
import { emptyPersonEdit } from "../../src/shared/edit.ts";
import type { ContactKind } from "../../src/shared/vocab.ts";

/** Builders for obviously fictional people, so tests read as the scenario they describe. */

export function contact(
	kind: ContactKind,
	value: string,
	extra: Partial<ContactEdit> = {},
): ContactEdit {
	return {
		id: null,
		kind,
		label: "",
		value,
		valueLatin: "",
		extension: "",
		isPrimary: false,
		status: "active",
		...extra,
	};
}

export function identity(
	organization: { local?: string; latin?: string },
	titles: Array<{ local?: string; latin?: string }>,
	extra: Partial<IdentityEdit> = {},
): IdentityEdit {
	return {
		id: null,
		organizationId: null,
		organization: { local: organization.local ?? "", latin: organization.latin ?? "" },
		organizationKind: "company",
		department: { local: "", latin: "" },
		isPrimary: false,
		isCurrent: true,
		startDate: null,
		endDate: null,
		note: "",
		titles: titles.map((title) => ({
			id: null,
			title: { local: title.local ?? "", latin: title.latin ?? "" },
			isCurrent: true,
		})),
		contacts: [],
		cardIds: [],
		...extra,
	};
}

export function person(
	name: { local?: string; latin?: string },
	extra: Partial<PersonEdit> = {},
): PersonEdit {
	return {
		...emptyPersonEdit(),
		name: { local: name.local ?? "", latin: name.latin ?? "" },
		...extra,
	};
}

/** 王大明: chairman of a company and president of an association, as one card might show. */
export function wangDaming(): PersonEdit {
	return person(
		{ local: "王大明", latin: "David Wang" },
		{
			identities: [
				identity(
					{ local: "範例科技股份有限公司", latin: "Example Technology Co., Ltd." },
					[
						{ local: "董事長", latin: "Chairman" },
						{ local: "執行長", latin: "CEO" },
					],
					{
						isPrimary: true,
						department: { local: "董事長室", latin: "Office of the Chairman" },
						contacts: [
							contact("phone", "(02) 2345-6789 分機 123", { label: "TEL" }),
							contact("email", "David.Wang@example.com"),
							contact("address", "台北市信義區信義路五段7號89樓", {
								valueLatin: "89F, No. 7, Sec. 5, Xinyi Rd., Xinyi Dist., Taipei City",
							}),
						],
					},
				),
				identity({ local: "台灣範例產業協會" }, [{ local: "理事長" }], {
					organizationKind: "association",
				}),
			],
			contacts: [contact("mobile", "0912-345-678")],
			tags: [
				{ name: "客戶", category: "relationship", source: "user" },
				{ name: "半導體", category: "industry", source: "ai" },
			],
		},
	);
}

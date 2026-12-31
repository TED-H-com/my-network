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

/** Only the thirteenth word distinguishes the two contacts. */
const sharedWords = "台 北 桃 園 新 竹 苗 栗 彰 化 台中 台南";
export const everyWord = { query: `${sharedWords} 高雄`, other: `${sharedWords} 屏東` };

export function personWithTags(latin: string, count: number): PersonEdit {
	return person(
		{ latin },
		{
			tags: Array.from({ length: count }, (_, i) => ({
				name: `Group ${i + 1}`,
				category: "custom",
				source: "user",
			})),
		},
	);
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

/**
 * Everything stored about one invented person, each value unlike anything a prompt would say, so
 * that a test can tell which of it reached a provider.
 */
export const PRIVATE = {
	nameLocal: "歐陽芷晴",
	nameLatin: "Zhiqing Ouyang",
	reading: "おうよう しせい",
	nickname: "晴晴姐",
	organization: "鯨落海洋科技股份有限公司",
	organizationLatin: "Whalefall Ocean Technology Inc.",
	department: "深海事業群",
	departmentLatin: "Abyssal Business Group",
	title: "營運長",
	titleLatin: "Chief Operating Officer",
	roleNote: "明年可能調去新加坡",
	office: "(07) 5550-1234",
	mobile: "0987-654-321",
	email: "zhiqing@whalefall.example",
	address: "高雄市鼓山區濱海一路99號",
	addressLatin: "No. 99, Binhai 1st Rd., Gushan Dist., Kaohsiung",
	note: "女兒今年考上醫學系",
	followupNote: "約吃飯談合資",
} as const;

export function ouyang(): PersonEdit {
	return person(
		{ local: PRIVATE.nameLocal, latin: PRIVATE.nameLatin },
		{
			reading: PRIVATE.reading,
			nickname: PRIVATE.nickname,
			note: PRIVATE.note,
			nextFollowupDate: "2027-01-15",
			nextFollowupNote: PRIVATE.followupNote,
			identities: [
				identity(
					{ local: PRIVATE.organization, latin: PRIVATE.organizationLatin },
					[{ local: PRIVATE.title, latin: PRIVATE.titleLatin }],
					{
						isPrimary: true,
						department: { local: PRIVATE.department, latin: PRIVATE.departmentLatin },
						note: PRIVATE.roleNote,
						contacts: [
							contact("phone", PRIVATE.office),
							contact("address", PRIVATE.address, { valueLatin: PRIVATE.addressLatin }),
						],
					},
				),
			],
			contacts: [contact("mobile", PRIVATE.mobile), contact("email", PRIVATE.email)],
			tags: [{ name: "客戶", category: "relationship", source: "user" }],
		},
	);
}

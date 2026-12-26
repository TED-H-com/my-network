import { type Bilingual, bilingual as b } from "../../src/shared/bilingual.ts";
import type { Relationship } from "../../src/shared/confirm.ts";
import { emptyPersonEdit, type PersonEdit } from "../../src/shared/edit.ts";
import {
	type CardExtraction,
	type ExtractedContact,
	type ExtractedIdentity,
	type ExtractedTag,
	emptyExtraction,
} from "../../src/shared/extraction.ts";
import { addDays } from "../../src/shared/ids.ts";
import type { OrgKind } from "../../src/shared/vocab.ts";

function organization(kind: OrgKind, name: Bilingual, address: Bilingual) {
	return { kind, name, address };
}
const tide = organization(
	"company",
	b("潮弧光譜科技股份有限公司", "Tidearc Spectra Co., Ltd."),
	b("澄灣市星砂區潮鐘路 18 號", "18 Tidebell Rd., Clearbay"),
);
const society = organization(
	"association",
	b("星砂海圖共創協會", "Starsand Chartmakers Guild"),
	b("澄灣市月槳街 23 號", "23 Moonoar St., Clearbay"),
);
const council = organization(
	"government",
	b("澄灣市海岸諮詢委員會", "Clearbay Coastal Advisory Board"),
	b("澄灣市雲帆廣場 2 號", "2 Cloudsail Sq., Clearbay"),
);
const press = organization(
	"company",
	b("霧港折頁印務社", "Fogport Foldworks"),
	b("霧港市青鰭路 36 號", "36 Bluefin Rd., Mistport"),
);
const reef = organization(
	"foundation",
	b("弦礁微光基金會", "Chordreef Glow Foundation"),
	b("澄灣市琴礁街 11 號", "11 Lyre Reef St., Clearbay"),
);
const atelier = organization(
	"company",
	b("合同会社月凪測景", "Lunacalm Survey LLC"),
	b("日本 霞帆県月凪市灯貝町 3-8", "3-8 Lanternshell, Tsukinagi, Japan"),
);

function contact(kind: ExtractedContact["kind"], value: string, valueLatin = ""): ExtractedContact {
	return { kind, label: "", value, valueLatin, extension: "" };
}

export interface SeedCard {
	reading: CardExtraction;
	relationship: Relationship;
	design: number;
	desk: boolean;
}

const occasions = [
	"潮汐地圖工作坊",
	"星砂海圖年會",
	"海岸步道說明會",
	"霧港紙品展",
	"潮間帶導覽",
	"港灣設計週",
];
const notes = [
	"約好交換潮位圖的測試心得。",
	"討論下季的志工培訓。",
	"一起走訪北岸的三個觀測點。",
	"看過防水紙樣，適合野外手冊。",
	"可協助安排潮池觀察。",
	"會後分享了夜間導視的案例。",
];

export function network(seed: number, today: string) {
	const phone = (index: number) =>
		`0900-000-0${String(((seed >>> 0) + index) % 100).padStart(2, "0")}`;
	const imported = [
		{ name: "夏沐汐", email: "muxi.chart@example.net", org: "波箋圖錄社" },
		{ name: "萊星渝", email: "xingyu.bay@example.org", org: "潮弧光譜科技股份有限公司" },
		{ name: "Elio Fennwick", email: "elio.fennwick@example.com", org: "Kelmarch Paper Lab" },
	].map((row, i) => ({ ...row, phone: phone(20 + i) }));
	const vcard = imported
		.map((row) =>
			[
				"BEGIN:VCARD",
				"VERSION:3.0",
				`FN:${row.name}`,
				`ORG:${row.org}`,
				`EMAIL:${row.email}`,
				`TEL;TYPE=CELL:${row.phone}`,
				"END:VCARD",
				"",
			].join("\r\n"),
		)
		.join("");
	function role(
		index: number,
		org: typeof tide,
		department: Bilingual,
		title: Bilingual,
		email: string,
	): ExtractedIdentity {
		return {
			organization: org.name,
			organizationKind: org.kind,
			department,
			titles: [title],
			contacts: [
				contact("mobile", phone(index)),
				contact("email", email),
				contact("address", org.address.local, org.address.latin),
			],
		};
	}
	function card(design: number, name: Bilingual, identity: ExtractedIdentity): SeedCard {
		const reading = emptyExtraction();
		reading.person.name = name;
		const local = !!name.local;
		const latin = !!name.latin;
		if (local)
			reading.languages.push(identity.organization.local === atelier.name.local ? "ja" : "zh-Hant");
		if (latin) reading.languages.push("en");
		const printed = (text: Bilingual) => b(local ? text.local : "", latin ? text.latin : "");
		reading.identities = [
			{
				...identity,
				organization: printed(identity.organization),
				department: printed(identity.department),
				titles: identity.titles.map(printed),
				contacts: identity.contacts.map((c) =>
					c.kind === "address"
						? { ...c, value: local ? c.value : "", valueLatin: latin ? c.valueLatin : "" }
						: c,
				),
			},
		];
		if (design === 0)
			reading.uncertain = [
				{ path: "identities[0].contacts[2].value", reason: "門牌尾數可能是 8，請對照原圖。" },
			];
		const event = (design + (seed >>> 0)) % occasions.length;
		return {
			reading,
			design,
			desk: design === 0 || design === 5,
			relationship: {
				receivedDate: addDays(today, -(60 - design * 5)),
				occasion: occasions[event] ?? "",
				note: notes[event] ?? "",
				introducerText: imported[design % 3]?.name ?? "",
				introducerPersonId: null,
			},
		};
	}
	const lead = b("沐知嶼", "Mira Chihyu Mu");
	const curator = b("榆映澗", "Yin Chien Yu");
	function person(
		cards: SeedCard[],
		relationship: string,
		tags: ExtractedTag[],
		days: number | null = null,
		followup = "",
	) {
		return {
			cards,
			tags: [{ category: "relationship", name: relationship } satisfies ExtractedTag, ...tags],
			followup,
			date: days === null ? null : addDays(today, days),
		};
	}
	const contacts = [
		person(
			[
				card(
					0,
					lead,
					role(
						0,
						tide,
						b("海圖產品部", "Marine Products"),
						b("產品總監", "Product Director"),
						"mira.mu@example.com",
					),
				),
				card(
					1,
					lead,
					role(
						0,
						society,
						b("教育組", "Education"),
						b("常務理事", "Executive Director"),
						"mira.charts@example.org",
					),
				),
				card(
					2,
					lead,
					role(
						0,
						council,
						b("開放資料組", "Open Data"),
						b("諮詢委員", "Advisor"),
						"mira.coast@example.net",
					),
				),
			],
			"合作夥伴",
			[
				{ category: "industry", name: "海洋科技" },
				{ category: "function", name: "產品管理" },
				{ category: "expertise", name: "海圖設計" },
				{ category: "custom", name: "潮汐計畫" },
			],
			0,
			"寄出新版海岸圖，確認試用時間",
		),
		person(
			[
				card(
					3,
					curator,
					role(1, reef, b("展覽組", "Exhibitions"), b("策展人", "Curator"), "yin.reef@example.org"),
				),
			],
			"朋友",
			[{ category: "region", name: "澄灣" }],
			3,
			"約時間勘查展場動線",
		),
		person(
			[card(4, b("舒棠舟"), role(2, press, b("印製部"), b("紙材顧問"), "tang.paper@example.net"))],
			"供應商",
			[{ category: "industry", name: "印刷" }],
			-2,
			"確認手冊打樣報價",
		),
		person(
			[
				card(
					5,
					b("汐帆 灯乃", "Hino Shioho"),
					role(
						3,
						atelier,
						b("測量部", "Surveying"),
						b("技術部長", "Technical Director"),
						"hino.survey@example.com",
					),
				),
			],
			"合作夥伴",
			[{ category: "region", name: "日本" }],
			6,
			"分享測量資料格式",
		),
		person(
			[
				card(
					6,
					b("", "Nell Rivermere"),
					role(4, tide, b("", "Field Research"), b("", "Research Lead"), "nell.tide@example.com"),
				),
			],
			"客戶",
			[{ category: "expertise", name: "生態調查" }],
		),
		person(
			[
				card(
					7,
					b("甘初礁", "Chu Chiao Kan"),
					role(
						5,
						press,
						b("設計部", "Design"),
						b("美術指導", "Art Director"),
						"chiao.fold@example.net",
					),
				),
			],
			"供應商",
			[{ category: "region", name: "霧港" }],
		),
		person(
			[card(8, b("柳星舷"), role(6, society, b("志工組"), b("召集人"), "star.chart@example.org"))],
			"朋友",
			[{ category: "custom", name: "潮汐計畫" }],
		),
		person(
			[
				card(
					9,
					b("簡澄岬", "Cheng Chia Chien"),
					role(
						7,
						tide,
						b("海圖產品部", "Marine Products"),
						b("工程師", "Engineer"),
						"chia.tide@example.com",
					),
				),
			],
			"客戶",
			[{ category: "industry", name: "海洋科技" }],
			0,
			"回覆離線地圖的測試結果",
		),
	];
	const drafts = [
		card(
			10,
			b("陶禾潞", "Lu Tao"),
			role(8, reef, b("教育組", "Education"), b("講師", "Instructor"), "lu.reef@example.org"),
		),
		card(
			11,
			curator,
			role(1, society, b("出版組", "Publishing"), b("編輯", "Editor"), "yin.charts@example.org"),
		),
	];
	const owner: PersonEdit = {
		...emptyPersonEdit(),
		isSelf: true,
		name: b("郁晨帆", "Cera Yu"),
		identities: [
			role(
				9,
				organization(
					"company",
					b("織汐圖像工作室", "Weftide Atlas Studio"),
					b("澄灣市月槳街 52 號", "52 Moonoar St., Clearbay"),
				),
				b("設計部", "Design"),
				b("共同創辦人", "Co-founder"),
				"cera.yu@example.com",
			),
			role(
				9,
				society,
				b("出版組", "Publishing"),
				b("主編", "Editor in Chief"),
				"cera.editor@example.org",
			),
		].map((r, i) => ({
			...r,
			id: null,
			organizationId: null,
			isPrimary: i === 0,
			isCurrent: true,
			startDate: null,
			endDate: null,
			note: "",
			cardIds: [],
			titles: r.titles.map((title) => ({ id: null, title, isCurrent: true })),
			contacts: r.contacts.map((c) => ({
				...c,
				id: null,
				isPrimary: true,
				status: "active" as const,
			})),
		})),
	};
	return { contacts, drafts, imported, vcard, owner };
}

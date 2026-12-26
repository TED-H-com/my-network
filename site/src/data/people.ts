import { type Bilingual, bilingual as b } from "../../../src/shared/bilingual.ts";
import type { Contact, Identity, PersonDetail } from "../../../src/shared/model.ts";
import type { OrgKind } from "../../../src/shared/vocab.ts";

function role(
	id: string,
	kind: OrgKind,
	name: Bilingual,
	title: Bilingual,
	department: Bilingual,
	mobile: string,
	email: string,
	address: Bilingual,
): Identity {
	function item(kind: Contact["kind"], value: string, valueLatin = ""): Contact {
		return {
			kind,
			value,
			valueLatin,
			id: `${id}-${kind}`,
			identityId: id,
			label: "",
			normalized: "",
			extension: "",
			isPrimary: true,
			status: "active",
			sourceCardId: null,
		};
	}
	return {
		id,
		organization: { id: `${id}-org`, kind, name },
		department,
		isPrimary: kind === "company",
		isCurrent: true,
		startDate: null,
		endDate: null,
		note: "",
		cardIds: [],
		titles: [{ id: `${id}-title`, title, isCurrent: true, sourceCardId: null }],
		contacts: [
			item("mobile", mobile),
			item("email", email),
			item("address", address.local, address.latin),
		],
	};
}

function person(id: string, name: Bilingual, identities: Identity[]): PersonDetail {
	const date = "2026-12-22T00:00:00.000Z";
	return {
		id,
		name,
		identities,
		reading: "",
		nickname: "",
		isSelf: false,
		status: "active",
		note: "",
		lastContactedDate: null,
		nextFollowupDate: null,
		nextFollowupNote: "",
		avatarSha: null,
		avatarFaceId: null,
		contacts: [],
		tags: [],
		cards: [],
		photos: [],
		faces: [],
		createdAt: date,
		updatedAt: date,
	};
}
export const people = [
	person("mira", b("沐知嶼", "Mira Chihyu Mu"), [
		role(
			"tide",
			"company",
			b("潮弧光譜科技", "Tidearc Spectra"),
			b("產品總監", "Product Director"),
			b("海域產品部", "Marine Products"),
			"0900-000-036",
			"mira.tide@example.net",
			b("澄灣市星砂區潮鐘路 18 號", "18 Tidebell Rd., Clearbay"),
		),
		role(
			"charts",
			"association",
			b("星砂海圖共創協會", "Starsand Chartmakers Guild"),
			b("理事", "Director"),
			b("圖資組", "Mapping"),
			"0900-000-037",
			"mira.charts@example.org",
			b("澄灣市月槳街 23 號", "23 Moonoar St., Clearbay"),
		),
		role(
			"board",
			"government",
			b("澄灣市海岸諮詢委員會", "Clearbay Coastal Advisory Board"),
			b("諮詢委員", "Adviser"),
			b("步道組", "Trails"),
			"0900-000-038",
			"mira.board@example.org",
			b("澄灣市雲帆廣場 2 號", "2 Cloudsail Sq., Clearbay"),
		),
	]),
	person("elio", b("", "Elio Fennwick"), [
		role(
			"paper",
			"company",
			b("", "Kelmarch Paper Lab"),
			b("", "Designer"),
			b("", "Paper Design"),
			"0900-000-042",
			"elio.paper@example.com",
			b("", "36 Bluefin Rd., Mistport"),
		),
	]),
] satisfies PersonDetail[];

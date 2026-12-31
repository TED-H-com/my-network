import { describe, expect, it } from "vitest";
import { contact, identity, person } from "../../../../test/helpers/people.ts";
import { bilingual } from "../../../shared/bilingual.ts";
import { emptyDraft } from "../../../shared/extraction.ts";
import { organizationDetailSchema, personDetailSchema } from "../../../shared/model.ts";
import { timestamp, translate } from "../../i18n/index.tsx";
import { newRole } from "../cards/model.ts";
import {
	answerSubject,
	byCategory,
	faceBounds,
	fieldLabel,
	hasCorrection,
	matchingPath,
	orgForm,
	parseRecent,
	personDocument,
	type Recent,
	remember,
	scanMessage,
	targets,
	validName,
} from "./logic.ts";

describe("duplicate scan messages", () => {
	const progress = { id: "scan", scanned: 2, total: 2, opened: 1 };

	it("shows the saved finish time for every outcome in both languages", () => {
		const finishedAt = "2026-01-01T23:30:00.000Z";
		const scan = { ...progress, finishedAt };
		const en = timestamp(finishedAt, "en");
		const zh = timestamp(finishedAt, "zh-TW");
		expect(scanMessage({ ...scan, state: "done" }, "en")).toBe(
			`Scan complete · New questions: 1 · ${en}`,
		);
		expect(scanMessage({ ...scan, state: "done", opened: 0 }, "zh-TW")).toBe(
			`掃描完成，沒有新的重複聯絡人問題（${zh}）`,
		);
		expect(scanMessage({ ...scan, state: "cancelled" }, "en")).toBe(
			`Scan cancelled · New questions kept: 1 · ${en}`,
		);
		expect(scanMessage({ ...scan, state: "cancelled" }, "zh-TW")).toBe(
			`已取消掃描，保留 1 個新增的問題（${zh}）`,
		);
		expect(scanMessage({ ...scan, state: "failed" }, "en")).toBe(
			`Scan failed. Please try again. · ${en}`,
		);
		expect(scanMessage({ ...scan, state: "failed" }, "zh-TW")).toBe(
			`掃描失敗，請再試一次。（${zh}）`,
		);
	});

	it("leaves queued and running messages unchanged", () => {
		const scan = { ...progress, finishedAt: null };
		expect(scanMessage({ ...scan, state: "queued" }, "en")).toBe("Scan queued");
		expect(scanMessage({ ...scan, state: "running" }, "zh-TW")).toBe(
			"已掃描 2／2 位聯絡人，新增 1 個問題",
		);
	});
});

describe("Review notices", () => {
	it("keeps only nonblank corrections that differ from the selected value", () => {
		expect(hasCorrection("   ", "original")).toBe(false);
		expect(hasCorrection("", "original")).toBe(false);
		expect(hasCorrection("original", "original")).toBe(false);
		expect(hasCorrection("new", "")).toBe(true);
	});

	it("names the subject or the people being compared, including nicknames", () => {
		const people = {
			a: { name: bilingual("甲", "Alpha"), nickname: "A" },
			b: { name: bilingual(), nickname: "Beta" },
		};
		expect(answerSubject({ kind: "field_uncertain", personId: "a", payload: {} }, people)).toBe(
			"甲 Alpha",
		);
		expect(
			answerSubject(
				{
					kind: "duplicate_person",
					personId: null,
					payload: {
						scope: "pair",
						personIds: ["a", "b"],
						reasons: ["email"],
						faceSimilarity: null,
					},
				},
				people,
			),
		).toBe("甲 Alpha · Beta");
		expect(
			answerSubject(
				{
					kind: "duplicate_person",
					personId: null,
					payload: {
						scope: "card",
						candidates: [{ personId: "b", reasons: ["name"], faceSimilarity: null, score: 1 }],
					},
				},
				people,
			),
		).toBe("Beta");
		expect(
			answerSubject(
				{
					kind: "face_match",
					personId: null,
					payload: {
						faceId: "face",
						candidates: [
							{ personId: "a", similarity: 0.8 },
							{ personId: "missing", similarity: 0.7 },
						],
					},
				},
				people,
			),
		).toBe("甲 Alpha");
		expect(answerSubject({ kind: "duplicate_person", personId: null, payload: {} }, people)).toBe(
			"",
		);
	});
});

describe("review corrections", () => {
	const org = { id: "o", kind: "company", name: bilingual("試驗社") };
	const record = personDetailSchema.parse({
		...person({ local: "試驗甲" }),
		id: "p",
		status: "active",
		avatarSha: null,
		createdAt: "v1",
		updatedAt: "v2",
		photos: [],
		cards: [],
		faces: [],
		contacts: [
			{
				...contact("email", "alpha@example.test"),
				id: "c",
				normalized: "alpha@example.test",
				identityId: null,
				sourceCardId: "card",
			},
		],
		identities: [
			{
				...identity({}, []),
				organization: org,
				id: "r",
				cardIds: ["card"],
				titles: [{ id: "t", title: bilingual("職員"), isCurrent: false, sourceCardId: "card" }],
			},
		],
	});
	it("keeps ids, card links and revision, omitting read-only fields", () => {
		const save = personDocument(record);
		expect(save.baseUpdatedAt).toBe("v2");
		expect(save.edit.identities).toMatchObject([
			{
				id: "r",
				organizationId: "o",
				organization: org.name,
				organizationKind: "company",
				cardIds: ["card"],
				titles: [{ id: "t", isCurrent: false }],
			},
		]);
		expect(save.edit.contacts).toEqual([contact("email", "alpha@example.test", { id: "c" })]);
		expect(save.edit).not.toHaveProperty("cards");
	});
	it("resolves a shifted title by value and never guesses between duplicates", () => {
		const save = personDocument(record);
		const path = "identities[3].titles[2].local";
		expect(matchingPath(save, path, "職員")).toBe("identities[0].titles[0].local");
		expect(matchingPath(save, path, "其他")).toBe("");
		save.edit.identities.push(identity({}, [{ local: "職員" }]));
		expect(matchingPath(save, path, "職員")).toBe("");
	});
	it("changes only the chosen fields in a fresh document", () => {
		const save = personDocument(record);
		const fields = targets(save);
		fields.find((field) => field.path === "person.reading")?.set("Reading");
		fields.find((field) => field.path === "identities[0].organization.latin")?.set("New");
		fields.find((field) => field.path === "sharedContacts[0].value")?.set("updated@example.test");
		expect(save.edit.reading).toBe("Reading");
		expect(save.edit.identities[0]).toMatchObject({
			organizationId: null,
			organization: { local: "試驗社", latin: "New" },
		});
		expect(save.edit.contacts[0]?.value).toBe("updated@example.test");
		expect(record.contacts[0]?.value).toBe("alpha@example.test");
		expect(record.identities[0]?.organization).toEqual(org);
	});
	it("localizes labels and numbers roles from one", () => {
		const t = translate.bind(null, "en");
		expect(fieldLabel("identities[1].titles[2].latin", t)).toBe("Title · Latin · Role 2");
		const draft = emptyDraft();
		const role = newRole(true);
		role.organization = bilingual("測試組織", "Sample");
		role.contacts.push({ kind: "address", value: "", valueLatin: "", label: "", extension: "" });
		draft.identities.push(role);
		expect(fieldLabel("identities[0].contacts[0].value", t, draft, "latin")).toBe(
			"Address · Sample",
		);
		expect(fieldLabel("identities[0].contacts[0].extension", t, draft)).toBe(
			"Address · Extension · 測試組織",
		);
		expect(fieldLabel("unknown-field", t)).toBe("unknown-field");
	});
});

it("builds organization forms and checks both scripts and length", () => {
	const form = orgForm();
	expect(form.baseUpdatedAt).toBeNull();
	expect(validName(form)).toBe(false);
	expect(validName({ ...form, name: bilingual(" ", "Example") })).toBe(true);
	expect(validName({ ...form, name: bilingual("a".repeat(501)) })).toBe(false);
	const org = organizationDetailSchema.parse({
		...form,
		id: "o",
		personCount: 0,
		members: [],
		name: bilingual("試驗社"),
		website: "example.test",
		note: "retain",
		updatedAt: "v1",
	});
	expect(orgForm(org)).toEqual({
		...form,
		name: org.name,
		website: org.website,
		note: org.note,
		baseUpdatedAt: "v1",
	});
});

it("groups categories in vocabulary order, preserving order within groups", () => {
	const items = [
		{ category: "custom", name: "B" },
		{ category: "industry", name: "A" },
		{ category: "custom", name: "C" },
	] as const;
	expect(byCategory([...items])).toEqual([
		{ category: "industry", items: [items[1]] },
		{ category: "custom", items: [items[0], items[2]] },
	]);
});

it("scales pixel boxes to the displayed image, including normalized large photos", () => {
	const box = { x: 256, y: 512, width: 128, height: 256 };
	expect(faceBounds(box, 1024, 2048)).toEqual({
		left: "25%",
		top: "25%",
		width: "12.5%",
		height: "12.5%",
	});
	expect(faceBounds(box, 3200, 6400)).toEqual(faceBounds(box, 2048, 4096));
});

describe("private search history", () => {
	it("rejects malformed storage and invalid search modes", () => {
		for (const value of [null, "{", "[]", '[{"mode":"other","text":"abc"}]'])
			expect(parseRecent(value)).toEqual([]);
	});
	it("keeps keyword limits in code points and questions in UTF-16 units", () => {
		for (const [mode, size] of [
			["q", 200],
			["ask", 250],
		] as const) {
			const entry = { mode, text: "𠮷".repeat(size) };
			expect(parseRecent(JSON.stringify([entry]))).toEqual([entry]);
			expect(parseRecent(JSON.stringify([{ mode, text: `${entry.text}x` }]))).toEqual([]);
		}
	});
	it("deduplicates within a mode and limits history to eight", () => {
		const keyword: Recent = { mode: "q", text: "example" };
		const ask: Recent = { mode: "ask", text: "example" };
		const items = remember([ask, keyword], keyword);
		expect(parseRecent(JSON.stringify(items))).toEqual([keyword, ask]);
		expect(
			remember(
				Array.from({ length: 12 }, () => ask),
				keyword,
			),
		).toHaveLength(8);
	});
});

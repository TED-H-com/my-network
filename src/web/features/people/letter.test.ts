import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { bilingual } from "../../../shared/bilingual.ts";
import type { Contact, Identity } from "../../../shared/model.ts";
import type { UiLanguage } from "../../../shared/vocab.ts";
import { LanguageProvider, translate, useLanguage } from "../../i18n/index.tsx";
import {
	letterBody,
	letterTemplate,
	mailtoLink,
	publicSignature,
	recipients,
	resetField,
	senderRoles,
} from "./letter.ts";
import { newContact, newRole } from "./model.ts";

const name = bilingual("林範例", "Ari Example");
const both = { id: "one", occasion: "交流會", receivedDate: "2026-12-30" };
const person = { name, cards: [both] };

function Preview({ check }: { check: (ui: UiLanguage) => void }) {
	check(useLanguage().language);
	return null;
}

function withUi(initialLanguage: UiLanguage, check: (ui: UiLanguage) => void) {
	const props = { initialLanguage, children: createElement(Preview, { check }) };
	renderToStaticMarkup(createElement(LanguageProvider, props));
}

describe("letter template", () => {
	for (const [local, latin] of [
		["林範例", "Ari Example"],
		["林範例", ""],
		["", "Ari Example"],
		["", ""],
	] as const) {
		const who = bilingual(local, latin);
		for (const [occasion, receivedDate, zh, en] of [
			["交流會", "2026-12-30", "在 2026 年 12 月 30 日的交流會", " at 交流會 on 30 December 2026"],
			["交流會", null, "在交流會", " at 交流會"],
			["", "2026-01-02", "", ""],
			["", null, "", ""],
		] as const) {
			const source = { name: who, cards: [{ id: "one", occasion, receivedDate }] };
			const label = JSON.stringify([local, latin, occasion, receivedDate]);
			it(`zh-TW ${label}`, () => {
				expect(letterTemplate(source, "zh-TW", "", {}, "one")).toEqual({
					subject: occasion ? "很高興在交流會認識您" : "保持聯絡",
					message: `${local || latin ? `${local || latin} ` : ""}您好：\n\n${zh ? `很高興${zh}認識您。\n` : ""}期待日後有機會進一步交流。\n\n敬祝\n商祺`,
					signature: "",
				});
			});
			it(`en ${label}`, () => {
				expect(letterTemplate(source, "en", "", {}, "one")).toEqual({
					subject: occasion ? "Great to meet you at 交流會" : "Staying in touch",
					message: `${latin || local ? `Dear ${latin || local},` : "Hello,"}\n\n${en ? `It was a pleasure to meet you${en}.\n` : ""}I look forward to staying in touch.\n\nBest regards,`,
					signature: "",
				});
			});
		}
	}
	it.each(["en", "zh-TW"] as const)(
		"uses the %s catalog with the opposite UI language",
		(language) => {
			const en = language === "en";
			const second = { id: "two", occasion: "論壇", receivedDate: "2025-01-02" };
			const imported = {
				id: "import",
				occasion: "  ",
				receivedDate: "2026-11-10",
				createdAt: "2026-11-10",
			};
			withUi(en ? "zh-TW" : "en", (ui) => {
				expect(ui).not.toBe(language);
				const draft = (
					cards: { id: string; occasion: string; receivedDate: string }[],
					choice?: string,
				) => letterTemplate({ name, cards }, language, "A", {}, choice);
				const neutral = draft([]);
				expect(neutral).toEqual({
					subject: en ? "Staying in touch" : "保持聯絡",
					message: en
						? "Dear Ari Example,\n\nI look forward to staying in touch.\n\nBest regards,"
						: "林範例 您好：\n\n期待日後有機會進一步交流。\n\n敬祝\n商祺",
					signature: "A",
				});
				expect(draft([imported], "import")).toEqual(neutral);
				expect(draft([both])).toEqual(neutral);
				const cards = [both, second];
				expect(draft(cards)).toEqual(neutral);
				expect(draft(cards, "missing")).toEqual(neutral);
				expect(draft(cards, "one")).toEqual(draft([both], "one"));
				expect(draft(cards, "two").message).toContain(
					en ? "at 論壇 on 2 January 2025" : "在 2025 年 1 月 2 日的論壇",
				);
				expect(draft(cards, "two").subject).toBe(
					en ? "Great to meet you at 論壇" : "很高興在論壇認識您",
				);
				expect(draft(cards, "")).toEqual(neutral);
			});
		},
	);
	it("uses phone labels from the letter catalog", () => {
		for (const language of ["en", "zh-TW"] as const) {
			const signature = publicSignature(name, role, language);
			expect(signature).toContain(
				`${translate(language, "people.letter.template.mobile")} 202-555-0102`,
			);
		}
	});
	it("spaces a Latin or numbered occasion from the Chinese text around it", () => {
		const card = { ...both, occasion: "Example 2026", receivedDate: "2026-06-02" };
		const zh = letterTemplate({ name, cards: [card] }, "zh-TW", "", {}, card.id);
		expect(zh.subject).toBe("很高興在 Example 2026 認識您");
		expect(zh.message).toContain("很高興在 2026 年 6 月 2 日的 Example 2026 認識您。");
		const mixed = letterTemplate(
			{ name, cards: [{ ...card, occasion: "第 3 屆 AI 論壇" }] },
			"zh-TW",
			"",
			{},
			card.id,
		);
		expect(mixed.subject).toBe("很高興在第 3 屆 AI 論壇認識您");
	});
	it.each(["subject", "message", "signature"] as const)(
		"preserves only edited %s including empty text and resets to the new template",
		(field) => {
			const next = letterTemplate(person, "en", "Second");
			for (const value of ["", "mine"]) {
				const edits = { [field]: value };
				expect(letterTemplate(person, "zh-TW", "First", edits, both.id)[field]).toBe(value);
				expect(letterTemplate(person, "en", "Second", edits)).toEqual({ ...next, [field]: value });
				const rest = resetField({ subject: "A", signature: "B", message: "C" }, field);
				expect(Object.keys(rest)).toHaveLength(2);
				expect(letterTemplate(person, "en", "Second", rest)[field]).toBe(next[field]);
			}
		},
	);
});
function point(kind: Contact["kind"], value: string, id = value): Contact {
	return {
		...newContact(),
		kind,
		value,
		id,
		identityId: "role",
		normalized: "",
		sourceCardId: null,
	};
}
const role: Identity = {
	...newRole(true),
	id: "role",
	organization: { id: "org", kind: "company", name: bilingual("範例社", "Example") },
	department: bilingual("企劃", "Planning"),
	note: "private note",
	titles: [
		{ id: "one", title: bilingual("主編", "Editor"), isCurrent: true, sourceCardId: null },
		{ id: "two", title: bilingual("舊職", "Former"), isCurrent: false, sourceCardId: null },
	],
	contacts: [
		point("website", "example.org"),
		point("email", "work@example.org"),
		point("phone", "202-555-0101"),
		point("mobile", "202-555-0102"),
		{ ...point("phone", "202-555-0103"), status: "retired" },
		point("address", "Private street"),
		point("other", "Hidden"),
		point("fax", "202-555-0104"),
	],
};
it("lists current senders first without reordering their roles", () => {
	const past = { ...role, id: "past", isCurrent: false };
	const other = { ...role, id: "other" };
	expect(senderRoles({ identities: [past, role, other] })).toEqual([role, other, past]);
	expect(senderRoles(null)).toEqual([]);
});
it("includes only the selected public role in the signature and mail link", () => {
	const owner = { name, contacts: [point("phone", "202-555-0100")], identities: [role] };
	const signature = publicSignature(owner.name, role, "en");
	expect(signature).toBe(
		"Ari Example\nEditor\nPlanning\nExample\nTel 202-555-0101\nMobile 202-555-0102\nFax 202-555-0104\nwork@example.org\nexample.org",
	);
	expect(publicSignature(name, role, "zh-TW")).toContain("林範例\n主編\n企劃\n範例社\n");
	const href = mailtoLink("mailto:test@example.org", letterTemplate(person, "en", signature));
	expect(decodeURIComponent(href ?? "")).toContain("Editor");
	expect(decodeURIComponent(href ?? "")).not.toMatch(
		/private note|202-555-0100|202-555-0103|Former/,
	);
});
it("omits blank lines, falls back by script and shows titles held in a past role", () => {
	const sparse = {
		...role,
		organization: null,
		department: bilingual(),
		titles: role.titles.filter((t) => !t.isCurrent),
		contacts: [
			point("email", " "),
			{ ...point("phone", "02-2345-6789#12"), normalized: "+886223456789", extension: "12" },
			{ ...point("fax", "02-2345-6790"), normalized: "+886223456790" },
		],
	};
	expect(publicSignature(bilingual("林範例"), sparse, "en")).toBe(
		"林範例\nTel 02-2345-6789 ext. 12\nFax 02-2345-6790",
	);
	expect(publicSignature(bilingual("", "Ari"), { ...sparse, isCurrent: false }, "zh-TW")).toBe(
		"Ari\n舊職\n電話 02-2345-6789 分機 12\n傳真 02-2345-6790",
	);
});
it("lists actionable role addresses before personal ones in detail order", () => {
	const mail = point("email", "a+test@example.org");
	const list = recipients({
		identities: [
			{
				...role,
				contacts: [
					{
						...mail,
						label: "Team",
						normalized: "a+test@example.org",
						valueLatin: "alternate@example.org",
					},
					point("phone", "202-555-0101"),
				],
			},
			role,
		],
		contacts: [point("email", "home@example.org"), { ...mail, status: "retired" }],
	});
	expect(list.map((r) => r.label)).toEqual([
		"a+test@example.org · Team · 範例社 Example",
		"alternate@example.org · Team · 範例社 Example",
		"work@example.org · 範例社 Example",
		"home@example.org",
	]);
	expect(list[1]?.href).toBe("mailto:alternate@example.org");
	expect(list[0]?.href).toBe("mailto:a%2Btest@example.org");
});
it("percent encodes UTF-8, punctuation and CRLF without changing copied text", () => {
	const letter = { subject: "中 &?#%", message: "文\n&?\r\n#%\rOK", signature: "署名" };
	expect(letterBody(letter)).toBe("文\n&?\r\n#%\rOK\n\n署名");
	expect(mailtoLink("mailto:a@example.org", letter)).toBe(
		"mailto:a@example.org?subject=%E4%B8%AD%20%26%3F%23%25&body=%E6%96%87%0D%0A%26%3F%0D%0A%23%25%0D%0AOK%0D%0A%0D%0A%E7%BD%B2%E5%90%8D",
	);
	expect(mailtoLink(undefined, letter)).toBeNull();
});
it("writes a subject with line breaks on one line in the link", () => {
	// The server stores an occasion as written, line breaks included, and the subject quotes it.
	const letter = {
		subject: "Great to meet you at Expo\r\nHall 2\nB",
		message: "M",
		signature: "S",
	};
	expect(mailtoLink("mailto:a@example.org", letter)).toBe(
		"mailto:a@example.org?subject=Great%20to%20meet%20you%20at%20Expo%20Hall%202%20B&body=M%0D%0A%0D%0AS",
	);
});
it("allows exactly 2,000 encoded characters and blocks 2,001", () => {
	const link = (message: string) =>
		mailtoLink("mailto:a@example.org", { subject: "中", message, signature: "末" });
	const body = "x".repeat(2000 - (link("")?.length ?? 0));
	expect(link(body)).toHaveLength(2000);
	expect(link(`${body}x`)).toBeNull();
	expect(link("中".repeat(300))).toBeNull();
	expect(link("x".repeat(2001))).toBeNull();
});

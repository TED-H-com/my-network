import { describe, expect, it, vi } from "vitest";
import { cardSvgQuerySchema, peopleQuerySchema } from "../../../shared/api.ts";
import { bilingual } from "../../../shared/bilingual.ts";
import { emptyPersonEdit, identityEditSchema, personEditSchema } from "../../../shared/edit.ts";
import { type Contact, type PersonCard, personDetailSchema } from "../../../shared/model.ts";
import { digitalUrls, peopleUrl } from "../../data/people.ts";
import { translate } from "../../i18n/index.tsx";
import {
	changedFields,
	contactLink,
	earliest,
	editorChecks,
	filters,
	implicitPerson,
	newContact,
	newRole,
	newTitle,
	replaceAt,
	snapshot,
	toggle,
	updateRole,
} from "./model.ts";

describe("implicit desktop selection", () => {
	const alpha = { id: "alpha" };
	const beta = { id: "beta" };

	it("keeps the shown contact through insertions and reordering", () => {
		const shown = implicitPerson([beta], undefined);
		expect(shown).toBe(beta.id);
		expect(implicitPerson([alpha, beta], shown)).toBe(beta.id);
	});

	it("starts fresh for a new search or a missing contact, including empty results", () => {
		expect(implicitPerson([alpha, beta], undefined)).toBe(alpha.id);
		expect(implicitPerson([alpha], beta.id)).toBe(alpha.id);
		expect(implicitPerson([], beta.id)).toBeUndefined();
	});
});

describe("editable people", () => {
	const address = {
		...newContact(),
		kind: "address" as const,
		id: "address",
		value: "臺北市測試路 ７ 號",
		valueLatin: "7 Test Rd.",
		status: "retired" as const,
		isPrimary: true,
	};
	const source = { ...address, sourceCardId: "c", identityId: "role", normalized: "" };
	const title = { ...newTitle(), id: "title", title: bilingual("主編", "Editor") };
	const role = {
		...newRole(true),
		id: "role",
		organization: bilingual("測試社"),
		organizationKind: "guild" as const,
		organizationId: "org",
		cardIds: ["c"],
		titles: [title],
		contacts: [address],
	};
	const base = {
		...emptyPersonEdit(),
		name: bilingual("測試"),
		isSelf: true,
		avatarFaceId: "face",
		identities: [role],
		tags: [{ name: "測試群組", source: "ai" as const, category: "industry" as const }],
	};
	it("reconstitutes an entire edit, stripping only read model fields", () => {
		const detail = personDetailSchema.parse({
			...base,
			id: "p",
			status: "active",
			createdAt: "a",
			updatedAt: "b",
			cards: [],
			photos: [],
			faces: [],
			avatarSha: "s",
			tags: base.tags.map((tag) => ({ ...tag, id: "t" })),
			identities: [
				{
					...role,
					organization: { id: "org", name: role.organization, kind: "guild" },
					contacts: [source],
					titles: [{ ...title, sourceCardId: "c" }],
				},
			],
		});
		expect(snapshot(detail)).toEqual(base);
		expect(
			snapshot({
				...detail,
				identities: detail.identities.map((r) => ({ ...r, organization: null })),
			}).identities[0],
		).toMatchObject({ organizationId: null, organization: bilingual(), organizationKind: "other" });
		expect(snapshot(null, true)).toMatchObject({ isSelf: true, identities: [newRole(true)] });
	});
	it("preserves the original title id as past only when a current title changes", () => {
		const edited = {
			...base,
			identities: [{ ...role, titles: [{ ...title, title: bilingual("總編", "Chief") }] }],
		};
		const { preserveTitles } = editorChecks(base);
		const saved = preserveTitles(edited);
		expect(saved.identities[0]?.titles).toEqual([
			{ ...newTitle(), title: bilingual("總編", "Chief") },
			{ ...title, isCurrent: false },
		]);
		expect(preserveTitles(base)).toEqual(base);
		expect(editorChecks(saved).preserveTitles(saved)).toEqual(saved);
		expect(edited.identities[0]?.titles).toHaveLength(1);
		expect(changedFields(base, { ...saved, note: "new" })).toEqual(["note", "identities"]);
	});
	it("rejects blanks that the server would drop, invalid dates and excess fields", () => {
		const { validation } = editorChecks(base);
		expect(validation(base)).toBeNull();
		expect(validation(emptyPersonEdit())).toBe("people.substance");
		expect(validation({ ...base, contacts: [newContact()] })).toBe("people.blank");
		expect(validation({ ...base, identities: [{ ...role, titles: [newTitle()] }] })).toBe(
			"people.blank",
		);
		expect(validation({ ...base, identities: [{ ...newRole(true), note: "text" }] })).toBe(
			"people.emptyRole",
		);
		expect(validation({ ...base, nextFollowupDate: "2026-02-29" })).toBe("people.limits");
		expect(validation({ ...base, name: bilingual("a".repeat(501)) })).toBe("people.limits");
		expect(validation({ ...emptyPersonEdit(), contacts: [address] })).toBeNull();
	});
	it("accepts a role's organization or contact as the only substance of a person", () => {
		const empty = newRole(true);
		const draft = { ...emptyPersonEdit(), identities: [empty] };
		const { validation } = editorChecks(draft);
		expect(validation(draft)).toBe("people.substance");
		for (const detail of [
			{ organization: role.organization },
			{ contacts: [address] },
			{ organizationId: role.organizationId },
		]) {
			expect(validation({ ...draft, identities: [{ ...empty, ...detail }] })).toBeNull();
		}
	});
	it("checks each changed role once and reuses title history across unrelated edits", () => {
		const draft = { ...base, identities: [role, newRole(false)] };
		const { validation, preserveTitles } = editorChecks(draft);
		const parse = vi.spyOn(identityEditSchema, "safeParse");
		try {
			expect(validation(draft)).toBeNull();
			expect(parse).toHaveBeenCalledTimes(2);
			for (const nickname of ["A", "Ad", "Ada"]) {
				expect(validation({ ...draft, nickname })).toBeNull();
			}
			expect(parse).toHaveBeenCalledTimes(2);

			const renamed = { ...role, titles: [{ ...title, title: bilingual("總編") }] };
			const edit = { ...draft, identities: updateRole(draft.identities, 0, renamed) };
			expect(edit.identities[1]).toBe(draft.identities[1]);
			expect(validation(edit)).toBeNull();
			const saved = preserveTitles(edit);
			expect(saved.identities[0]?.titles).toHaveLength(2);
			expect(parse).toHaveBeenCalledTimes(3);

			const noted = {
				...edit,
				identities: updateRole(edit.identities, 0, { ...renamed, note: "編輯部" }),
			};
			expect(validation(noted)).toBeNull();
			expect(preserveTitles(noted).identities[0]?.titles).toBe(saved.identities[0]?.titles);
			expect(parse).toHaveBeenCalledTimes(4);
		} finally {
			parse.mockRestore();
		}
	});
	it("matches document limits and gives blank and empty fields priority", () => {
		const { validation } = editorChecks(base);
		const most = { ...base, identities: Array.from({ length: 100 }, () => newRole(false)) };
		expect(personEditSchema.safeParse(most).success).toBe(true);
		expect(validation(most)).toBeNull();
		for (const draft of [
			{ ...base, identities: Array.from({ length: 101 }, () => newRole(false)) },
			{ ...base, contacts: Array(101).fill(address) },
			{
				...base,
				tags: [...base.tags, { name: "", source: "user" as const, category: "custom" as const }],
			},
			{ ...base, identities: [{ ...role, startDate: "2025-02-29" }] },
		]) {
			expect(personEditSchema.safeParse(draft).success).toBe(false);
			expect(validation(draft)).toBe("people.limits");
		}
		const empty = { ...newRole(true), note: "text" };
		const draft = { ...emptyPersonEdit(), identities: [empty], nextFollowupDate: "invalid" };
		expect(validation({ ...draft, identities: [empty, { ...role, titles: [newTitle()] }] })).toBe(
			"people.blank",
		);
		expect(validation(draft)).toBe("people.substance");
		expect(validation({ ...draft, nickname: "A" })).toBe("people.emptyRole");
	});
	it("changes the primary role and removes only the selected entry", () => {
		const roles = updateRole([role, newRole(false)], 1, newRole(true));
		expect(roles.map((r) => r.isPrimary)).toEqual([false, true]);
		expect(updateRole(roles, 0, null)).toEqual([newRole(true)]);
		expect(replaceAt([1, 2, 3], 1, 6)).toEqual([1, 6, 3]);
	});
	it("uses the first dated card regardless of input order", () => {
		const card: PersonCard = {
			id: "one",
			receivedDate: null,
			occasion: "",
			introducerText: "",
			introducerPersonId: null,
			note: "",
			identityIds: [],
			images: [],
			createdAt: "2024",
		};
		expect(earliest([card])).toBeUndefined();
		expect(
			earliest([
				card,
				{ ...card, receivedDate: "2021-01-01" },
				{ ...card, receivedDate: "2020-01-01", occasion: "show" },
			])?.occasion,
		).toBe("show");
	});
	it("uses normalized links, escapes addresses and never executes free text", () => {
		const link = (kind: Contact["kind"], value: string, normalized = "", extension = "") =>
			contactLink({ ...source, kind, value, normalized, extension }, value);
		expect(link("address", address.value)).toContain(encodeURIComponent(address.value));
		expect(link("mobile", "(123)", "+123", "42")).toBe("tel:+123;ext=42");
		expect(link("email", "TEST@example.test", "test@example.test")).toBe(
			"mailto:test@example.test",
		);
		expect(link("telegram", "@sample")).toBe("https://t.me/sample");
		expect(link("whatsapp", "+1 23")).toBe("https://wa.me/123");
		expect(link("website", "example.test")).toBe("https://example.test");
		expect(link("website", "javascript:alert(1)")).toBeNull();
		expect(link("other", "https://example.test")).toBeNull();
		expect(link("linkedin", "https://linkedin.com/example")).toBe("https://linkedin.com/example");
	});
	it.each([
		["test@example.test", "mailto:test@example.test"],
		['"a@b"@example.test', "mailto:%22a%40b%22@example.test"],
		["a+tag@example.test", "mailto:a%2Btag@example.test"],
		["王@example.test", "mailto:%E7%8E%8B@example.test"],
		["a@例子.test", "mailto:a@%E4%BE%8B%E5%AD%90.test"],
		["no address", "mailto:no%20address"],
	])("builds a mailto link for %s", (value, expected) => {
		expect(contactLink({ ...source, kind: "email", value }, value)).toBe(expected);
	});
	it("uses the displayed email when the normalized address is empty", () => {
		const email = {
			...source,
			kind: "email" as const,
			value: "王@example.test",
			valueLatin: "Wang@example.test",
		};
		expect(contactLink(email, email.valueLatin)).toBe("mailto:Wang@example.test");
	});
});

describe("filters and card options", () => {
	it("round trips all filter groups and removes just one at a time with a fresh cursor", () => {
		const query = peopleQuerySchema.parse({
			q: "甲 & B",
			any: [["甲", "A"], ["B"]],
			organizationId: "org",
			orgKinds: ["company", "guild"],
			tagIds: ["t"],
			status: "archived",
			self: "only",
			followup: "due",
			face: "with",
			sort: "recent",
			receivedFrom: "2025-01-01",
			cursor: "15",
			limit: 5,
		});
		const url = new URL(peopleUrl(query, "id"), "http://localhost");
		expect(url.pathname).toBe("/people/id");
		expect(peopleQuerySchema.parse(Object.fromEntries(url.searchParams))).toEqual(query);
		const chips = filters(
			query,
			[{ id: "t", name: "Test", category: "industry" }],
			"Company",
			(key) => translate("en", key),
			"en",
		);
		expect(chips).toHaveLength(13);
		expect(chips.find((c) => c.label === "Test")?.next.tagIds).toEqual([]);
		expect(chips.find((c) => c.label === "甲 / A")?.next.any).toEqual([["B"]]);
		expect(chips.find((c) => c.key === "face")?.next.face).toBe("any");
		expect(chips.every((chip) => chip.next.cursor === undefined && chip.next.limit === 5)).toBe(
			true,
		);
		expect(toggle(["a"], "b")).toEqual(["a", "b"]);
	});
	it("shares validated options across preview, PNG and sheet", () => {
		const options = cardSvgQuerySchema.parse({
			accent: "#123456",
			script: "latin",
			photo: "1",
			size: "91x55",
		});
		const urls = digitalUrls("p", "r", options, 600, "Letter", false);
		for (const path of Object.values(urls)) {
			expect(path).toContain("/api/people/p/identities/r/card");
			expect(path).toContain("script=latin&size=91x55&accent=%23123456&photo=1");
		}
		expect(urls.png).toContain("dpi=600");
		expect(urls.sheet).toContain("paper=Letter&cropMarks=0");
		expect(() => digitalUrls("p", "r", { ...options, accent: "#xx" }, 300, "A4", true)).toThrow();
	});
});

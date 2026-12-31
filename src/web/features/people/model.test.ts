import { describe, expect, it, vi } from "vitest";
import { role as storedRole } from "../../../../test/helpers/person-detail.ts";
import { cardSvgQuerySchema, peopleQuerySchema } from "../../../shared/api.ts";
import { bilingual } from "../../../shared/bilingual.ts";
import { emptyPersonEdit, identityEditSchema, personEditSchema } from "../../../shared/edit.ts";
import { type Contact, type PersonCard, personDetailSchema } from "../../../shared/model.ts";
import { CONTACT_KINDS } from "../../../shared/vocab.ts";
import { digitalUrls, peopleUrl } from "../../data/people.ts";
import { translate } from "../../i18n/index.tsx";
import { displayNumber } from "../phone-format.ts";
import {
	changedFields,
	contactActions,
	contactMove,
	earliest,
	editorChecks,
	filters,
	implicitPerson,
	newContact,
	newRole,
	newTitle,
	personLabel,
	replaceAt,
	shareRoles,
	snapshot,
	toggle,
	updateRole,
} from "./model.ts";

it("labels a contact with both names, then the nickname or the localized fallback", () => {
	const name = bilingual("測試乙", "Example Guide");
	expect(personLabel({ name, nickname: "Guide" }, "Unnamed")).toBe("測試乙 Example Guide");
	expect(personLabel({ name: bilingual(), nickname: "Guide" }, "Unnamed")).toBe("Guide");
	expect(personLabel({ name: bilingual(), nickname: "" }, "未填姓名")).toBe("未填姓名");
});

it("opens only a unique card link directly and offers the applicable roles otherwise", () => {
	const a = storedRole({ id: "a", cardIds: ["one", "two"] });
	const b = storedRole({ id: "b", cardIds: ["two"] });
	const c = storedRole({ id: "c" });
	const roles = [a, b, c];
	expect(shareRoles(roles, "one")).toEqual({ roles: [a], direct: a });
	expect(shareRoles(roles, "two")).toEqual({ roles: [a, b], direct: undefined });
	expect(shareRoles(roles, "none")).toEqual({ roles, direct: undefined });
	expect(shareRoles([c], "none")).toEqual({ roles: [c], direct: undefined });
	expect(shareRoles([], "none")).toEqual({ roles: [], direct: undefined });
});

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

describe("moving contact details", () => {
	const row = { ...newContact(), value: "2025550143", label: "Desk", extension: "21" };
	const sibling = { ...row, extension: "22" };
	const role = { ...newRole(true), contacts: [sibling] };
	const other = newRole(false);
	const edit = { contacts: [row], identities: [role, other] };

	it("moves just the selected unsaved row, preserving both null IDs and distinct extensions", () => {
		expect(contactMove(edit, row, null)).toBeNull();
		const first = contactMove(edit, row, role);
		expect.assert(typeof first === "function");
		const after = first();
		expect(after.contacts).toEqual([]);
		expect(after.identities[0]?.contacts).toEqual([sibling, row]);
		expect(after.identities[0]?.contacts[1]).toBe(row);
		expect(after.identities[1]).toBe(other);
		expect(edit.contacts).toEqual([row]);
		expect(role.contacts).toEqual([sibling]);
		const next = contactMove(after, row, other);
		expect.assert(typeof next === "function");
		const moved = next();
		expect(moved.identities.map((r) => r.contacts)).toEqual([[sibling], [row]]);
		const back = contactMove(moved, row, null);
		expect.assert(typeof back === "function");
		expect(back()).toEqual(edit);
	});

	it("keeps IDs, distinct translations and unrelated kinds when moving a bilingual address", () => {
		const address = {
			...row,
			id: "address",
			kind: "address" as const,
			extension: "",
			value: "台北",
			valueLatin: "Taipei",
		};
		const office = {
			...role,
			contacts: [
				{ ...address, id: "address2", valueLatin: "Taipei City" },
				{ ...address, id: "other", kind: "other" as const },
			],
		};
		const move = contactMove({ contacts: [address], identities: [office] }, address, office);
		expect.assert(typeof move === "function");
		expect(move().identities[0]?.contacts).toEqual([...office.contacts, address]);
	});

	it("keeps the last free slot and refuses a full list in either direction", () => {
		const contacts = Array.from({ length: 99 }, (_, i) => ({ ...newContact(), value: String(i) }));
		const free = { ...other, contacts };
		const full = { ...other, contacts: [...contacts, sibling] };
		const last = contactMove({ contacts: [row], identities: [free] }, row, free);
		expect.assert(typeof last === "function");
		expect(last().identities[0]?.contacts).toHaveLength(100);
		expect(contactMove({ contacts: [row], identities: [full] }, row, full)).toBe("people.moveFull");
		expect(
			contactMove(
				{ contacts: full.contacts, identities: [{ ...other, contacts: [row] }] },
				row,
				null,
			),
		).toBe("people.moveFull");
	});

	it("leaves exact duplicate, tax ID and primary conflicts to the owner", () => {
		const target = { ...other, contacts: [{ ...row, value: " 2025550143 " }] };
		expect(contactMove({ ...edit, identities: [target] }, row, target)).toBe(
			"people.moveDuplicate",
		);
		const primary = { ...row, isPrimary: true };
		const destination = { ...other, contacts: [{ ...sibling, isPrimary: true }] };
		expect(
			contactMove({ contacts: [primary], identities: [destination] }, primary, destination),
		).toBe("people.movePrimary");
		const tax = { ...newContact(), kind: "other" as const, label: "統一編號", value: "12345678" };
		const owned = { ...other, contacts: [{ ...tax, value: "87654321" }] };
		expect(contactMove({ contacts: [tax], identities: [owned] }, tax, owned)).toBe(
			"people.moveTaxId",
		);
		expect(contactMove({ contacts: [primary], identities: [role] }, primary, role)).toBeTypeOf(
			"function",
		);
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
	const active = { ...source, status: "active" as const };
	const actions = (kind: Contact["kind"], value: string, normalized = "", extension = "") =>
		contactActions({ ...active, kind, value, normalized, extension }, value);
	it("gives a role tax ID no dial, message, mail or web action", () => {
		const tax = { ...active, kind: "other" as const, label: "統一編號", value: "04595257" };
		expect(contactActions(tax, tax.value)).toBeNull();
		expect(contactActions(tax, "https://example.test")).toBeNull();
	});
	it("never links a fax or a retired detail of any kind", () => {
		expect(actions("fax", "02 2345 6789", "+886223456789", "42")).toBeNull();
		for (const kind of CONTACT_KINDS) {
			expect(contactActions({ ...source, kind }, "12345678"), kind).toBeNull();
		}
	});
	it("calls the comparison number and offers a separate pause and mobile-only SMS", () => {
		expect(actions("phone", "02-2345-6789", "+886223456789")).toEqual({
			href: "tel:+886223456789",
		});
		expect(actions("phone", "02-2345-6789", "+886223456789", "042")).toEqual({
			href: "tel:+886223456789;ext=042",
			pause: "tel:+886223456789,042",
		});
		expect(actions("mobile", "0912 345 678", "+886912345678", "42")).toEqual({
			href: "tel:+886912345678;ext=42",
			pause: "tel:+886912345678,42",
			message: "sms:+886912345678",
		});
		expect(actions("mobile", "0912 345 678", "+886912345678")).toEqual({
			href: "tel:+886912345678",
			message: "sms:+886912345678",
		});
	});
	it("dials a valid number whatever is printed around it", () => {
		expect(actions("mobile", "Mobile: 0912 345 678 (Ana)", "+886912345678")).toEqual({
			href: "tel:+886912345678",
			message: "sms:+886912345678",
		});
		expect(actions("phone", "javascript:alert(1)", "+886223456789")).toEqual({
			href: "tel:+886223456789",
		});
	});
	it("dials any other number as printed, with its plus sign and without an embedded extension", () => {
		expect(actions("phone", "+886 2 1234", "88621234")).toEqual({ href: "tel:+88621234" });
		expect(actions("phone", "tel:+886-2-1234")).toEqual({ href: "tel:+88621234" });
		expect(actions("mobile", "(１２) 3")).toEqual({ href: "tel:123", message: "sms:123" });
		expect(actions("phone", "23 45.67–89", "23456789")).toEqual({ href: "tel:23456789" });
		expect(actions("phone", "12345 ext. 99", "", "99")).toEqual({
			href: "tel:12345;ext=99",
			pause: "tel:12345,99",
		});
		expect(actions("phone", "tel:123", "", "1,2")).toEqual({ href: "tel:123" });
	});
	it.each([
		"unknown",
		"+12-ABC-3",
		"2345-6789/6790",
		"*123#",
		"1234 5678, 1234 5679",
		"+",
		"( )",
		"+()",
	])("leaves %s for manual dialing when it is not a valid number", (value) => {
		expect(actions("phone", value, value.replace(/\D/g, ""))).toBeNull();
		expect(actions("mobile", value)).toBeNull();
	});
	const foreign = [
		"javascript:alert(1)",
		"  JaVaScRiPt:1",
		"java\nscript:1",
		"data:text/plain,123",
		"file:///123",
		"x+custom.2-foo:123",
		"ftp://example.org/123",
	];
	it.each(foreign)("keeps %s as text, or as the text of a map search", (value) => {
		for (const kind of CONTACT_KINDS) {
			const built = actions(kind, value);
			if (kind === "address")
				expect(built).toEqual({
					href: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(value)}`,
				});
			else expect(built, kind).toBeNull();
		}
	});
	it("keeps the map link of an address that starts with a label", () => {
		expect(actions("address", "Office: 5F, No. 7")?.href).toBe(
			"https://www.google.com/maps/search/?api=1&query=Office%3A%205F%2C%20No.%207",
		);
	});
	it("uses normalized links, escapes addresses and never executes free text", () => {
		const link = (kind: Contact["kind"], value: string, normalized = "") =>
			actions(kind, value, normalized)?.href ?? null;
		expect(link("address", address.value)).toContain(encodeURIComponent(address.value));
		expect(link("website", "http://example.test")).toBe("http://example.test");
		expect(link("website", "example.test:8080/path")).toBe("https://example.test:8080/path");
		expect(link("website", "https://")).toBeNull();
		expect(link("email", "mailto:owner@example.test")).toBe("mailto:owner@example.test");
		expect(link("email", "MAILTO:owner@example.test")).toBe("mailto:owner@example.test");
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
		expect(contactActions({ ...active, kind: "email", value }, value)?.href).toBe(expected);
	});
	it("uses the displayed email when the normalized address is empty", () => {
		const email = {
			...active,
			kind: "email" as const,
			value: "王@example.test",
			valueLatin: "Wang@example.test",
		};
		expect(contactActions(email, email.valueLatin)?.href).toBe("mailto:Wang@example.test");
	});
});

describe("local phone display", () => {
	const preferences = { defaultRegion: "TW", language: "zh-TW", showLocalNumbers: true } as const;
	it.each([
		["phone", "+886 2 2345 6789", "02 2345 6789"],
		["phone", "+886 2 2345 6789 分機 42", "02 2345 6789"],
		["phone", "+886 2 2345 6789 分機４２", "02 2345 6789"],
		["mobile", "00886 912 345 678", "0912 345 678"],
		["fax", "+886223456789", "02 2345 6789"],
		["other", "+886223456789", "+886223456789"],
		["phone", "02-2345-6789", "02-2345-6789"],
		["phone", "+88621234567", "+88621234567"],
		["phone", "+886 2 2345 6789 office", "+886 2 2345 6789 office"],
		["phone", "+1 202 555 0137", "+1 202 555 0137"],
	] as const)(
		"formats only verified international numbers in my region (%s %s)",
		(kind, value, expected) => {
			expect(displayNumber(kind, value, preferences)).toBe(expected);
			expect(displayNumber(kind, value, { ...preferences, showLocalNumbers: false })).toBe(value);
			expect(displayNumber(kind, value, undefined)).toBe(value);
		},
	);
	it("follows a different default region", () => {
		expect(displayNumber("phone", "+1 202 555 0137", { ...preferences, defaultRegion: "US" })).toBe(
			"(202) 555-0137",
		);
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
		expect(urls.qrSvg).toBe("/api/people/p/identities/r/qr.svg?size=91x55&script=latin");
		expect(urls.qrPng).toBe("/api/people/p/identities/r/qr.png?size=91x55&script=latin");
		for (const path of [urls.png, urls.svg, urls.sheet]) {
			expect(path).toContain("/api/people/p/identities/r/card");
			expect(path).toContain("script=latin&size=91x55&accent=%23123456&photo=1");
		}
		expect(urls.png).toContain("dpi=600");
		expect(urls.sheet).toContain("paper=Letter&cropMarks=0");
		expect(() => digitalUrls("p", "r", { ...options, accent: "#xx" }, 300, "A4", true)).toThrow();
	});
});

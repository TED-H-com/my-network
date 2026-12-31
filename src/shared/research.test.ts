import { expect, it } from "vitest";
import { bilingual } from "./bilingual.ts";
import { ROLE_LIMITS } from "./edit.ts";
import { newId } from "./ids.ts";
import {
	acceptResearchSchema,
	researchAcceptedSchema,
	researchListSchema,
	researchPutSchema,
	researchQueuedSchema,
	researchSettingSchema,
	researchVersionSchema,
} from "./research.ts";

const source = { url: "https://example.org/", title: "Journal" };
const finding = { text: "Edits the journal.", sources: [source] };
const query = { name: bilingual("測試甲"), organization: bilingual(), titles: [] };
const version = {
	id: newId(),
	cardId: newId(),
	version: 1,
	sameContact: true,
	provider: "anthropic",
	model: "mock-model",
	createdAt: new Date().toISOString(),
	status: "done",
	reason: null,
	findings: [finding],
	query,
	accepted: [0],
};

it("requires explicit consent and base, a job id, and contact eligibility on every version", () => {
	expect(researchSettingSchema.safeParse({}).success).toBe(false);
	expect(researchPutSchema.safeParse({ enabled: true }).success).toBe(false);
	expect(researchQueuedSchema.safeParse({ jobId: "" }).success).toBe(false);
	expect(researchVersionSchema.parse(version)).toEqual(version);
	expect(researchVersionSchema.safeParse({ ...version, sameContact: undefined }).success).toBe(
		false,
	);
	expect(researchListSchema.safeParse({ items: [], running: "true" }).success).toBe(false);
	const failed = {
		...version,
		provider: "openai",
		sameContact: false,
		status: "failed",
		reason: "research_off",
		query: null,
		findings: [],
		accepted: null,
	};
	expect(researchListSchema.parse({ items: [failed, version] })).toEqual({
		items: [failed, version],
	});
});

it("bounds the query, findings, sources and accepted indexes without truncation", () => {
	const valid = (patch: object) =>
		researchVersionSchema.safeParse({ ...version, ...patch }).success;
	const titles = Array(ROLE_LIMITS.titles).fill(bilingual("測試職稱"));
	const longest = { url: source.url.padEnd(2048, "a"), title: "a".repeat(2048) };
	const full = { text: "a".repeat(1000), sources: Array(5).fill(longest) };
	expect(valid({ query: { ...query, titles }, findings: Array(12).fill(full) })).toBe(true);
	expect(valid({ query: { ...query, titles: [...titles, bilingual()] } })).toBe(false);
	expect(valid({ findings: Array(13).fill(finding) })).toBe(false);
	for (const fields of [
		{ text: "" },
		{ text: `${full.text}a` },
		{ sources: [] },
		{ sources: Array(6).fill(source) },
	])
		expect(valid({ findings: [{ ...finding, ...fields }] })).toBe(false);
	for (const fields of [
		{ url: `${longest.url}a` },
		{ title: `${longest.title}a` },
		...[
			"invalid",
			"http://example.org",
			"https://name@example.org",
			"https://:password@example.org",
		].map((url) => ({ url })),
	])
		expect(valid({ findings: [{ ...finding, sources: [{ ...source, ...fields }] }] })).toBe(false);
	for (const accepted of [[], [-1], [12], [0.5], Array(13).fill(0), Array(12).fill(11)]) {
		expect(acceptResearchSchema.safeParse({ findings: accepted }).success).toBe(
			accepted.length === 12,
		);
		expect(researchAcceptedSchema.safeParse({ personId: newId(), accepted }).success).toBe(
			accepted.length === 12,
		);
	}
});

it("checks source links where URL.parse does not exist, as in Safari before 18", () => {
	const parse = Object.getOwnPropertyDescriptor(URL, "parse");
	Reflect.deleteProperty(URL, "parse");
	try {
		expect("parse" in URL).toBe(false);
		expect(researchListSchema.parse({ items: [version] })).toEqual({ items: [version] });
		for (const url of ["invalid", "https://name@example.org"])
			expect(
				researchVersionSchema.safeParse({
					...version,
					findings: [{ ...finding, sources: [{ ...source, url }] }],
				}).success,
			).toBe(false);
	} finally {
		if (parse) Object.defineProperty(URL, "parse", parse);
	}
	expect(typeof URL.parse).toBe("function");
});

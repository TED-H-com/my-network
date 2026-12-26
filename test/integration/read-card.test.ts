import { describe, expect, it } from "vitest";
import { createStructuredLLM } from "../../src/server/ai/factory.ts";
import type { LlmImage, StructuredLLM } from "../../src/server/ai/types.ts";
import { SYSTEM_PROMPT } from "../../src/server/extract/prompt.ts";
import { collectQrFacts } from "../../src/server/extract/qr.ts";
import { readCard } from "../../src/server/extract/read.ts";
import { parseQrPayload } from "../../src/server/qr/payload.ts";
import { AppError } from "../../src/shared/errors.ts";
import {
	CHECK_REASONS,
	checkReason,
	emptyExtraction,
	readFieldPath,
} from "../../src/shared/extraction.ts";
import type { AiProvider } from "../../src/shared/vocab.ts";
import { MOCK_API_KEY } from "../../tools/mock-upstream/server.ts";
import { rejection, testImage, useMockUpstream } from "../../tools/mock-upstream/testkit.ts";

/**
 * A card read from end to end, once per provider: the product's own prompt, schema and images go
 * through the real adapter and SDK, over HTTP, to the mock upstream speaking that provider's wire
 * format; the answer comes back through validation and the check against the card's QR code.
 *
 * Everything on the card is made up. No real provider is called.
 */

interface Subject {
	provider: AiProvider;
	model: string;
	/** The schema name as the provider's wire format carries it; null where it carries none. */
	schemaName: string | null;
	/** Hosted providers count thinking against the output limit, so the adapter sends headroom. */
	outputLimit: number;
}

const SUBJECTS: readonly Subject[] = [
	{ provider: "anthropic", model: "mock-claude-large", schemaName: null, outputLimit: 20_192 },
	{ provider: "gemini", model: "mock-gemini-large", schemaName: null, outputLimit: 20_192 },
	{ provider: "openai", model: "mock-gpt-large", schemaName: "business_card", outputLimit: 20_192 },
	{
		provider: "openai-compatible",
		model: "mock-gpt-small",
		schemaName: "business_card",
		outputLimit: 8192,
	},
];

/** What a model would send for a two-sided card that lists a company and an association. */
const MODEL_ANSWER = {
	person: { name: { local: "林雅婷", latin: "Ya-Ting Lin" }, reading: "" },
	identities: [
		{
			organization: { local: "範例科技股份有限公司", latin: "Example Technology Co., Ltd." },
			organizationKind: "company",
			department: { local: "海外事業處", latin: "Overseas Business Division" },
			titles: [
				{ local: "協理", latin: "Associate Vice President" },
				{ local: "發言人", latin: "Spokesperson" },
			],
			contacts: [
				{
					kind: "phone",
					label: "TEL",
					value: "(02) 2345-6789 分機 123",
					valueLatin: "",
					extension: "",
				},
				{ kind: "mobile", label: "手機", value: "0912-345-678", valueLatin: "", extension: "" },
				// Misread: "rn" where the card prints "m".
				{
					kind: "email",
					label: "E-mail",
					value: "yating.lin@exarnple.com",
					valueLatin: "",
					extension: "",
				},
				{
					kind: "address",
					label: "",
					value: "110 台北市信義區信義路五段\n7號12樓",
					valueLatin: "12F., No. 7, Sec. 5, Xinyi Rd.,\nXinyi Dist., Taipei City 110, Taiwan",
					extension: "",
				},
			],
		},
		{
			organization: { local: "台灣範例產業協會", latin: "Taiwan Example Industry Association" },
			organizationKind: "association",
			department: { local: "", latin: "" },
			titles: [{ local: "常務理事", latin: "Managing Director" }],
			contacts: [],
		},
	],
	sharedContacts: [
		{ kind: "line", label: "LINE", value: "yating_lin", valueLatin: "", extension: "" },
	],
	suggestedTags: [
		{ name: "半導體", category: "industry" },
		{ name: "台北", category: "region" },
	],
	languages: ["zh-Hant", "en"],
	uprightRotation: "0",
	uncertain: [
		{ path: "identities[1].titles[0].latin", reason: "The line is small and partly covered." },
	],
	otherText: ["統一編號 12345678"],
};

/** The code printed on the same card. */
const CARD_QR = [
	"BEGIN:VCARD",
	"VERSION:3.0",
	"N:林;雅婷;;;",
	"FN:林雅婷",
	"ORG:範例科技股份有限公司",
	"TEL;TYPE=CELL:+886912345678",
	"EMAIL:yating.lin@example.com",
	"END:VCARD",
].join("\r\n");

const WRONG_KEY = "wrong-key-7c1e09ab55d2";

describe.each(SUBJECTS)("reading a card through the $provider adapter", (subject) => {
	const mock = useMockUpstream();

	const llm = (apiKey = MOCK_API_KEY): StructuredLLM =>
		createStructuredLLM(
			{ provider: subject.provider, model: subject.model, apiKey, baseUrl: mock().url },
			{ retryBaseDelayMs: 1 },
		);

	const sides = async (): Promise<LlmImage[]> => [
		await testImage("image/jpeg", "FRONT"),
		await testImage("image/jpeg", "BACK"),
	];

	it("returns both scripts, every organisation and title, and marks what is in doubt", async () => {
		mock().control.enqueue({ value: MODEL_ANSWER });
		const qr = collectQrFacts([parseQrPayload(CARD_QR)]);

		const result = await readCard(llm(), { images: await sides(), qr });
		const { extraction } = result;

		expect(result.model).toBe(subject.model);
		expect(result.usage.inputTokens).toBeGreaterThan(0);
		expect(result.usage.outputTokens).toBeGreaterThan(0);

		// Chinese and English side by side, never merged and never translated.
		expect(extraction.person.name).toEqual({ local: "林雅婷", latin: "Ya-Ting Lin" });
		expect(extraction.identities).toHaveLength(2);
		const [company, association] = extraction.identities;
		expect(company?.organization).toEqual({
			local: "範例科技股份有限公司",
			latin: "Example Technology Co., Ltd.",
		});
		expect(company?.department).toEqual({
			local: "海外事業處",
			latin: "Overseas Business Division",
		});
		expect(company?.titles).toEqual([
			{ local: "協理", latin: "Associate Vice President" },
			{ local: "發言人", latin: "Spokesperson" },
		]);
		expect(association?.organization.local).toBe("台灣範例產業協會");
		expect(association?.organizationKind).toBe("association");
		expect(association?.titles).toEqual([{ local: "常務理事", latin: "Managing Director" }]);

		// The extension leaves the number; the address keeps its wording, minus the line breaks.
		const contacts = company?.contacts ?? [];
		expect(contacts.find((entry) => entry.kind === "phone")).toMatchObject({
			value: "(02) 2345-6789",
			extension: "123",
		});
		expect(contacts.find((entry) => entry.kind === "address")).toMatchObject({
			value: "110 台北市信義區信義路五段7號12樓",
			valueLatin: "12F., No. 7, Sec. 5, Xinyi Rd., Xinyi Dist., Taipei City 110, Taiwan",
		});

		// The QR code settles the mobile number and corrects the misread address, visibly.
		const email = contacts.find((entry) => entry.kind === "email");
		expect(email?.value).toBe("yating.lin@example.com");
		const doubts = new Map(
			extraction.uncertain.map((entry) => [readFieldPath(extraction, entry.path), entry.reason]),
		);
		expect(doubts.get("yating.lin@example.com")).toBe(
			checkReason(CHECK_REASONS.qrReplaced, "yating.lin@exarnple.com"),
		);
		expect(doubts.get("Managing Director")).toBe("The line is small and partly covered.");
		expect(extraction.uncertain).toHaveLength(2);
		expect(contacts.filter((entry) => entry.kind === "mobile")).toHaveLength(1);

		expect(extraction.sharedContacts).toEqual([
			{ kind: "line", label: "LINE", value: "yating_lin", valueLatin: "", extension: "" },
		]);
		expect(extraction.suggestedTags).toEqual(MODEL_ANSWER.suggestedTags);
		expect(extraction.otherText).toEqual(["統一編號 12345678"]);
	});

	it("sends the product's prompt, schema and both sides the way the provider expects", async () => {
		mock().control.enqueue({ value: MODEL_ANSWER });
		const images = await sides();
		await readCard(llm(), { images });

		expect(mock().control.requests).toHaveLength(1);
		expect(mock().control.requests[0]).toMatchObject({
			provider: subject.provider,
			operation: "generate",
			model: subject.model,
			structuredOutput: "json_schema",
			schemaName: subject.schemaName,
			imageCount: 2,
			imageBytes: images.map((image) => image.bytes.byteLength),
			imageMediaTypes: ["image/jpeg", "image/jpeg"],
			imagesBeforeText: true,
			systemLength: SYSTEM_PROMPT.length,
			maxOutputTokens: subject.outputLimit,
			authValid: true,
			responseStatus: 200,
		});
	});

	it("accepts the smallest answer the schema allows as an empty reading", async () => {
		// With nothing scripted the mock answers with the minimal value for the schema it was sent,
		// so this also proves the schema arrives whole.
		const { extraction } = await readCard(llm(), { images: await sides() });
		expect(extraction).toEqual(emptyExtraction());
	});

	it("waits out a busy provider and reads the card on the next try", async () => {
		mock().control.enqueue({ status: 429, retryAfterSeconds: 0 }, { value: MODEL_ANSWER });
		const { extraction } = await readCard(llm(), { images: await sides() });
		expect(extraction.identities).toHaveLength(2);
		expect(mock().control.requests.map((request) => request.responseStatus)).toEqual([429, 200]);
	});

	it.each([
		["prose instead of JSON", { body: "malformed" }, "malformed"],
		["JSON of another shape", { value: { person: "nobody" } }, "malformed"],
		["an answer cut off by the token limit", { body: "truncated" }, "truncated"],
		["a refusal", { body: "refusal" }, "refused"],
	] as const)("reports %s without inventing a reading", async (_label, step, reason) => {
		mock().control.enqueue(step);
		const error = await rejection(readCard(llm(), { images: await sides() }));
		expect(error).toBeInstanceOf(AppError);
		expect(error).toMatchObject({ code: "upstream_failed", details: { reason } });
	});

	it("reports a key the provider does not accept, without repeating the key", async () => {
		const error = await rejection(readCard(llm(WRONG_KEY), { images: await sides() }));
		expect(error).toMatchObject({ code: "upstream_failed", details: { reason: "auth" } });
		const shown = JSON.stringify([(error as AppError).message, (error as AppError).details]);
		expect(shown).not.toContain(WRONG_KEY);
	});

	it("stops when the caller gives up", async () => {
		mock().control.enqueue({ delayMs: 60_000 });
		const abort = new AbortController();
		const reading = readCard(llm(), { images: await sides(), signal: abort.signal });
		const cancelled = new Error("The owner closed the card.");
		setTimeout(() => abort.abort(cancelled), 50);
		expect(await rejection(reading)).toBe(cancelled);
	});
});

describe("a server that only knows JSON mode", () => {
	const mock = useMockUpstream();

	it("is sent the schema inside the prompt, and the card is read all the same", async () => {
		mock().control.enqueue({ rejectJsonSchema: true }, { value: MODEL_ANSWER });
		const llm = createStructuredLLM(
			{
				provider: "openai-compatible",
				model: "mock-gpt-small",
				// A local server without any key.
				apiKey: MOCK_API_KEY,
				baseUrl: mock().url,
			},
			{ retryBaseDelayMs: 1 },
		);
		const images = [await testImage("image/png", "FRONT")];

		const first = await readCard(llm, { images });
		expect(first.extraction.identities).toHaveLength(2);
		const [refused, accepted] = mock().control.requests;
		expect(refused).toMatchObject({ structuredOutput: "json_schema", responseStatus: 400 });
		expect(accepted).toMatchObject({ structuredOutput: "json_object", responseStatus: 200 });
		// The schema travels in the prompt now.
		expect(accepted?.promptLength ?? 0).toBeGreaterThan((refused?.promptLength ?? 0) + 1000);

		// The server is remembered as a JSON-mode server: no second refusal on the next card.
		mock().control.enqueue({ value: MODEL_ANSWER });
		await readCard(llm, { images });
		expect(mock().control.requests).toHaveLength(3);
		expect(mock().control.requests[2]).toMatchObject({ structuredOutput: "json_object" });
	});
});

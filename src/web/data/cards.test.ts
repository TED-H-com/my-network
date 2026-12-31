import { afterEach, expect, it, vi } from "vitest";
import { cardCaptureSchema, cardSideUploadSchema } from "../../shared/api.ts";
import { bilingual } from "../../shared/bilingual.ts";
import { emptyRelationship } from "../../shared/confirm.ts";
import { emptyDraft } from "../../shared/extraction.ts";
import { cardsApi } from "./cards.ts";
import { uploadCard } from "./uploads.ts";

const relationship = { ...emptyRelationship(), occasion: "會議" };
const draft = emptyDraft();
const file = new File(["bytes"], "sample.png", { type: "image/png" });
afterEach(() => {
	vi.unstubAllGlobals();
});

it("sends the original files, key and JSON text, accepting both create and replay", async () => {
	const response = {
		id: "id",
		status: "draft",
		processStatus: "queued",
		extractionStatus: "pending",
		personId: null,
		receivedDate: null,
		name: bilingual(),
		organization: bilingual(),
		createdAt: "",
		updatedAt: "",
		images: [],
	};
	const send = vi
		.fn()
		.mockResolvedValueOnce(Response.json(response, { status: 201 }))
		.mockResolvedValueOnce(Response.json(response));
	vi.stubGlobal("fetch", send);
	const input = {
		front: file,
		back: file,
		portrait: file,
		relationship,
		clientKey: "card-123",
		createdAt: 1,
		attempts: 0,
		lastError: "",
		nextAt: 0,
	};
	for (let i = 0; i < 2; i++) {
		expect(await uploadCard(input)).toEqual(response);
		const [url, init] = send.mock.calls[i] ?? [];
		expect(url).toBe("/api/cards");
		expect(init.method).toBe("POST");
		const data = cardCaptureSchema.parse(Object.fromEntries(init.body));
		expect(data.relationship).toEqual(relationship);
		expect(data.clientKey).toBe(input.clientKey);
		for (const photo of [data.front, data.back, data.portrait]) {
			expect(photo?.name).toBe(file.name);
			expect(await photo?.text()).toBe("bytes");
		}
	}
});

it("handles cursor escaping and rejects malformed responses", async () => {
	const list = { items: [], nextCursor: "abc" };
	const send = vi
		.fn()
		.mockResolvedValueOnce(Response.json(list))
		.mockResolvedValueOnce(Response.json({}));
	vi.stubGlobal("fetch", send);
	expect(await cardsApi.list("draft", "a+b")).toEqual(list);
	expect(send.mock.calls[0]?.[0]).toBe("/api/cards?status=draft&cursor=a%2Bb");
	await expect(cardsApi.get("id")).rejects.toThrow();
});

it("uses the expected route, verb and body and propagates server conflicts", async () => {
	const send = vi.fn(async (_url: string, _options: RequestInit) =>
		Response.json({ error: { code: "conflict", message: "changed" } }, { status: 409 }),
	);
	vi.stubGlobal("fetch", send);
	const cardBase = "a".repeat(64);
	const preview = { cardBase, personId: "p", draft, isSelf: false, autoLink: true };
	const confirm = {
		cardBase,
		personId: "p",
		draft,
		isSelf: false,
		relationship,
		baseUpdatedAt: "version",
		faceIds: ["f"],
	};
	const adjust = { quad: null, rotation: 90 } as const;
	const cases: [() => Promise<unknown>, string, string, unknown?][] = [
		[cardsApi.dashboard, "GET", "dashboard"],
		[cardsApi.settings, "GET", "settings"],
		[cardsApi.self, "GET", "self"],
		[() => cardsApi.person("a/b"), "GET", "people/a%2Fb"],
		[() => cardsApi.people("a b", null), "GET", "people?q=a+b"],
		[() => cardsApi.neighbours("a/b", "archived"), "GET", "cards/a%2Fb/neighbours?status=archived"],
		[() => cardsApi.faces("id"), "GET", "cards/id/faces"],
		[() => cardsApi.readWaiting(true), "POST", "cards/read-waiting", { includeFailed: true }],
		[
			() => cardsApi.save("id", draft, { ...draft, otherText: ["old"] }),
			"PUT",
			"cards/id/draft",
			{ draft, base: { ...draft, otherText: ["old"] } },
		],
		[
			() => cardsApi.relationship("id", relationship, emptyRelationship()),
			"PUT",
			"cards/id/relationship",
			{ ...relationship, base: emptyRelationship() },
		],
		[() => cardsApi.reset("id", cardBase), "DELETE", `cards/id/draft?cardBase=${cardBase}`],
		[
			() => cardsApi.reset("id", cardBase, "reading"),
			"DELETE",
			`cards/id/draft?to=reading&cardBase=${cardBase}`,
		],
		[() => cardsApi.reprocess("id", false), "POST", "cards/id/reprocess", { replaceDraft: false }],
		[
			() => cardsApi.reprocess("id", true, undefined, draft),
			"POST",
			"cards/id/reprocess",
			{ replaceDraft: true, base: draft },
		],
		[() => cardsApi.adjust("id", "front", adjust), "POST", "cards/id/sides/front/adjust", adjust],
		[() => cardsApi.removeBack("id"), "DELETE", "cards/id/sides/back"],
		[() => cardsApi.preview("id", preview), "POST", "cards/id/preview", preview],
		[() => cardsApi.confirm("id", confirm), "POST", "cards/id/confirm", confirm],
		[() => cardsApi.detach("id", false), "POST", "cards/id/detach", { removeAdded: false }],
		[() => cardsApi.archive("id", false), "POST", "cards/id/archive"],
		[() => cardsApi.archive("id", true), "POST", "cards/id/restore"],
		[() => cardsApi.delete("id"), "DELETE", "cards/id"],
	];
	for (const [action, method, path, body] of cases) {
		await expect(action()).rejects.toMatchObject({ status: 409, message: "changed" });
		const call = send.mock.lastCall;
		expect(call?.[0]).toBe(`/api/${path}`);
		expect(call?.[1].method ?? "GET").toBe(method);
		expect(call?.[1].body).toBe(JSON.stringify(body));
	}
	await expect(cardsApi.replace("id", "back", file)).rejects.toMatchObject({ status: 409 });
	expect(send.mock.lastCall?.[0]).toBe("/api/cards/id/sides/back");
	const form = send.mock.lastCall?.[1].body;
	expect(form).toBeInstanceOf(FormData);
	if (form instanceof FormData)
		expect(cardSideUploadSchema.parse(Object.fromEntries(form)).image.name).toBe(file.name);
});

import { afterEach, describe, expect, it, vi } from "vitest";
import { emptyPersonEdit } from "../../../shared/edit.ts";
import { cardWarnings, exportSelected, peopleApi } from "../../data/people.ts";

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});
function responses(...values: Response[]) {
	const fetcher = vi.fn(async (_path: string, _init: RequestInit) => {
		const response = values.shift();
		if (!response) throw new Error("Unexpected request");
		return response;
	});
	vi.stubGlobal("fetch", fetcher);
	return fetcher;
}

describe("people requests", () => {
	it("reads percent encoded overflow and QR groups without downloading images", async () => {
		const text = ["測試 — É"];
		const fetcher = responses(
			new Response(null, {
				headers: {
					"X-Card-Qr": "reduced:social,second-script",
					"X-Card-Overflow": encodeURIComponent(JSON.stringify(text)),
				},
			}),
			new Response(null, { headers: { "X-Card-Qr": "none" } }),
			new Response(null),
		);
		const signal = new AbortController().signal;
		expect(await cardWarnings("/card.svg", signal)).toEqual({
			omitted: ["social", "second-script"],
			shortened: text,
			noQr: false,
		});
		expect(fetcher.mock.calls[0]?.[1].method).toBe("HEAD");
		expect((await cardWarnings("/card.svg", signal)).noQr).toBe(true);
		expect((await cardWarnings("/card.svg", signal)).omitted).toEqual([]);
	});
	it("exports an ids array in the body and downloads the named response", async () => {
		vi.useFakeTimers();
		const anchor = { href: "", download: "", click: vi.fn() };
		vi.stubGlobal("document", { createElement: () => anchor });
		const fetcher = responses(
			new Response("BEGIN:VCARD", {
				headers: { "Content-Disposition": "attachment; filename=test.vcf" },
			}),
		);
		await exportSelected("contacts.vcf", ["p", "q"]);
		expect(fetcher.mock.calls[0]).toMatchObject([
			"/api/export/contacts.vcf",
			{ method: "POST", body: '{"ids":["p","q"]}' },
		]);
		expect(anchor.download).toBe("test.vcf");
		expect(anchor.href).toMatch(/^blob:/);
		expect(anchor.click).toHaveBeenCalledOnce();
		vi.runAllTimers();
		await expect(exportSelected("contacts.vcf", [])).rejects.toThrow();
	});
	it("fails on errors and invalid response shapes", async () => {
		responses(
			Response.json({ error: { code: "forbidden", message: "Denied" } }, { status: 403 }),
			Response.json({ items: [] }),
		);
		await expect(exportSelected("contacts.csv", ["x"])).rejects.toMatchObject({
			code: "forbidden",
			message: "Denied",
		});
		await expect(peopleApi.list({})).rejects.toThrow();
	});
	it("keeps photo, avatar and face operations distinct", async () => {
		const file = new File(["bytes"], "photo.jpg");
		const fetcher = responses(
			Response.json({
				photo: {
					id: "photo",
					personId: "p",
					cardId: null,
					originalSha: "a",
					thumbSha: "b",
					width: 10,
					height: 20,
					createdAt: "now",
					faces: [],
				},
				suggestions: [],
			}),
			...Array.from({ length: 5 }, () => new Response(null, { status: 204 })),
		);
		expect((await peopleApi.photo("p", file)).photo.id).toBe("photo");
		const form = fetcher.mock.calls[0]?.[1].body;
		expect(form instanceof FormData && form.get("photo")).toBe(file);
		await peopleApi.decide("f", "p", "assign");
		await peopleApi.decide("f", "q", "reject");
		await peopleApi.avatar("p", null);
		await peopleApi.deletePhoto("pic");
		await peopleApi.remove("p", false);
		expect(fetcher.mock.calls.slice(1)).toMatchObject([
			["/api/faces/f/assign", { method: "POST", body: '{"personId":"p"}' }],
			["/api/faces/f/reject", { method: "POST", body: '{"personIds":["q"]}' }],
			["/api/people/p/avatar", { method: "PUT", body: '{"faceId":null}' }],
			["/api/photos/pic", { method: "DELETE" }],
			["/api/people/p", { method: "DELETE", body: '{"deleteCards":false}' }],
		]);
	});
	it("takes back a face and gets other suggestions in one request", async () => {
		const result = {
			faceId: "f/1",
			candidates: [{ personId: "q", faceId: "f2", similarity: 0.8 }],
		};
		const fetcher = responses(Response.json(result));
		expect(await peopleApi.unassign("f/1", "p")).toEqual(result);
		expect(fetcher.mock.calls).toMatchObject([
			["/api/faces/f%2F1/unassign", { method: "POST", body: '{"rejectPersonId":"p"}' }],
		]);
	});
	it("builds filtered URLs, asks once, queues suggestions and validates results", async () => {
		const page = { items: [], nextCursor: null, total: 0 };
		const fetcher = responses(
			Response.json(page),
			Response.json({ understood: "x", query: { q: "x" }, fallback: true, people: page }),
			Response.json({ queued: 1, alreadyQueued: 0, skipped: 0 }),
			Response.json({ personId: "p", reviewItemId: "r", tags: [] }),
			Response.json(page),
		);
		await peopleApi.list({ q: " a b ", cursor: "5" });
		expect(fetcher.mock.calls[0]?.[0]).toBe("/api/people?q=a+b&cursor=5");
		expect((await peopleApi.ask("x", 5)).fallback).toBe(true);
		expect((await peopleApi.queue(["p"])).queued).toBe(1);
		expect((await peopleApi.suggest("p")).reviewItemId).toBe("r");
		await peopleApi.organizations("test", "2");
		expect(fetcher.mock.calls[4]?.[0]).toContain("/api/organizations?q=test");
		expect(peopleApi.vcard("p", "r")).toBe("/api/people/p/identities/r/contact.vcf");
		expect(peopleApi.vcard("p")).toBe("/api/people/p/contact.vcf");
	});
	it("puts the edit version in a whole-document save and strips read-only tag ids", async () => {
		const edit = emptyPersonEdit();
		const tag = { id: "t", name: "tag", category: "custom" as const };
		const detail = {
			...edit,
			id: "p",
			createdAt: "then",
			updatedAt: "now",
			status: "active",
			avatarSha: null,
			photos: [],
			faces: [],
			cards: [],
		};
		const fetcher = responses(Response.json(detail), Response.json({ tag, changed: ["p"] }));
		await peopleApi.save("p", { edit, baseUpdatedAt: "then" });
		expect(fetcher.mock.calls[0]).toMatchObject([
			"/api/people/p",
			{ method: "PUT", body: JSON.stringify({ edit, baseUpdatedAt: "then" }) },
		]);
		await peopleApi.tag(["p"], tag, "add");
		expect(fetcher.mock.calls[1]?.[1].body).toBe(
			'{"personIds":["p"],"tag":{"name":"tag","category":"custom"},"action":"add"}',
		);
	});
});

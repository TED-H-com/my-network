import { afterEach, expect, it, vi } from "vitest";
import { person } from "../../../../test/helpers/people.ts";
import { personSummarySchema } from "../../../shared/model.ts";
import { overviewApi as api } from "../../data/overview.ts";

afterEach(() => {
	vi.restoreAllMocks();
});

it("encodes organization search and the numeric paging cursor", async () => {
	const result = { items: [], nextCursor: "40", total: 62 };
	const fetch = vi
		.spyOn(globalThis, "fetch")
		.mockResolvedValue(Response.json({ ...result, extra: true }));
	expect(await api.organizations({ q: " A & B ", kind: "company", sort: "recent" }, "20")).toEqual(
		result,
	);
	expect(fetch.mock.calls[0]?.[0]).toBe(
		"/api/organizations?q=A+%26+B&kind=company&sort=recent&limit=20&cursor=20",
	);
});

it("requests only open questions and submits the selected answer", async () => {
	const item = {
		id: "r",
		revision: "v2",
		kind: "duplicate_person",
		status: "resolved",
		cardId: null,
		personId: "p",
		createdAt: "at",
		resolvedAt: "later",
		payload: {},
	};
	const fetch = vi
		.spyOn(globalThis, "fetch")
		.mockResolvedValueOnce(
			Response.json({
				items: [],
				counts: {},
				nextCursor: null,
				people: {},
				faceCrops: {},
				cardThumbs: {},
			}),
		)
		.mockResolvedValueOnce(Response.json({ item, personId: "p" }));
	const lastReviewId = "019b0000-0000-7000-8000-000000000006";
	await api.review("duplicate_person", lastReviewId);
	const query = new URL(String(fetch.mock.calls[0]?.[0]), "http://127.0.0.1");
	expect(Object.fromEntries(query.searchParams)).toEqual({
		kind: "duplicate_person",
		status: "open",
		cursor: lastReviewId,
		limit: "10",
	});
	const answer = { action: "merge", keepPersonId: "p" } as const;
	expect((await api.answer("r", answer)).personId).toBe("p");
	expect(fetch.mock.calls[1]).toMatchObject([
		"/api/review/r/answer",
		{ method: "POST", body: JSON.stringify(answer) },
	]);
});

it("uses one multipart photo and validates returned face boxes", async () => {
	const fetch = vi
		.spyOn(globalThis, "fetch")
		.mockResolvedValue(Response.json({ faces: [{ box: { width: 0 }, score: 1, candidates: [] }] }));
	const photo = new File(["image bytes"], "photo.jpg", { type: "image/jpeg" });
	await expect(api.findFaces(photo)).rejects.toThrow();
	const [url, options] = fetch.mock.calls[0] ?? [];
	expect(url).toBe("/api/people/find-by-face");
	expect(options?.method).toBe("POST");
	expect(options?.body).toBeInstanceOf(FormData);
	if (options?.body instanceof FormData)
		expect([...options.body.entries()]).toEqual([["photo", photo]]);
});

it("logs contact with the displayed reminder in one request even if it was rescheduled", async () => {
	const record = {
		...person({ local: "追蹤甲" }),
		id: "p",
		updatedAt: "v2",
		createdAt: "v1",
		faces: [],
		cards: [],
		photos: [],
		status: "active",
		avatarSha: null,
		lastContactedDate: "2026-03-31",
		nextFollowupDate: "2026-03-31",
		nextFollowupNote: "問候",
	};
	const reminder = {
		person: personSummarySchema.parse({
			...record,
			identityCount: 0,
			cardCount: 0,
			headline: null,
		}),
		note: "問候",
	};
	const fetch = vi
		.spyOn(globalThis, "fetch")
		.mockResolvedValueOnce(
			Response.json({ ...record, nextFollowupDate: null, nextFollowupNote: "" }),
		)
		.mockResolvedValueOnce(Response.json({ ...record, nextFollowupDate: "2026-04-02" }));
	expect((await api.contacted(reminder)).nextFollowupDate).toBeNull();
	expect(fetch).toHaveBeenCalledTimes(1);
	expect(fetch.mock.calls[0]).toMatchObject([
		"/api/people/p/contacted",
		{
			method: "POST",
			body: JSON.stringify({ date: null, followup: { date: "2026-03-31", note: "問候" } }),
		},
	]);
	expect((await api.contacted(reminder)).nextFollowupDate).toBe("2026-04-02");
	expect(fetch).toHaveBeenCalledTimes(2);
});

it("sends the intended merge direction and parses no-content deletions", async () => {
	const tag = { id: "kept", name: "測試", category: "custom" };
	const fetch = vi
		.spyOn(globalThis, "fetch")
		.mockResolvedValueOnce(Response.json(tag))
		.mockResolvedValueOnce(new Response(null, { status: 204 }))
		.mockResolvedValueOnce(Response.json({ keptId: "a", mergedId: "b" }));
	expect(await api.mergeTag("kept", "old")).toEqual(tag);
	await api.deleteTag("kept");
	await api.mergeOrganization("a", "b");
	expect(fetch.mock.calls).toMatchObject([
		["/api/tags/kept/merge", { method: "POST", body: '{"mergedId":"old"}' }],
		["/api/tags/kept", { method: "DELETE" }],
		["/api/organizations/a/merge", { method: "POST", body: '{"mergedId":"b"}' }],
	]);
});

it("explicitly includes failed readings, and uses DELETE for clearing failed suggestions", async () => {
	const fetch = vi
		.spyOn(globalThis, "fetch")
		.mockResolvedValueOnce(Response.json({ queued: 4 }))
		.mockResolvedValueOnce(Response.json({ cleared: 2 }));
	expect(await api.readWaiting()).toEqual({ queued: 4 });
	expect(await api.clearFailed()).toEqual({ cleared: 2 });
	expect(fetch.mock.calls).toMatchObject([
		["/api/cards/read-waiting", { method: "POST", body: '{"includeFailed":true}' }],
		["/api/tags/suggestions/failed", { method: "DELETE" }],
	]);
});

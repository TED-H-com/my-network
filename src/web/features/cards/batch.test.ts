import { expect, it, vi } from "vitest";
import { emptyRelationship } from "../../../shared/confirm.ts";
import { prepareUpload, QueueFull, type Upload, uploadBody } from "../../data/uploads.ts";
import { carriedDetails, queueFronts, reviewFronts, withDetails } from "./batch.ts";

const file = (name: string, size = 10, type = "image/jpeg") =>
	new File([new Uint8Array(size)], name, { type });
const three = [file("same.jpg"), file("same.jpg"), file("last.jpg")];
const readable = async () => true;
const meeting = { ...emptyRelationship(), occasion: "Test gathering", receivedDate: "2026-01-02" };
const details = {
	...meeting,
	note: "Only for this person",
	introducerText: "Example",
	introducerPersonId: "person",
};

it("carries only a saved occasion and date, and nothing from skipped details", () => {
	expect(carriedDetails(details)).toEqual(meeting);
	expect(carriedDetails(emptyRelationship())).toEqual(emptyRelationship());
});

it("admits one of three with 199 waiting, none with 200, and never decodes overflow", async () => {
	const read = vi.fn(readable);
	const one = await reviewFronts(three, 199, 1024, read);
	expect(one.accepted.map((row) => row.position)).toEqual([1]);
	expect(one.excluded.map((row) => [row.position, row.reason])).toEqual([
		[2, "overLimit"],
		[3, "overLimit"],
	]);
	const full = await reviewFronts(three.slice(0, 1), 200, 1024, read);
	expect(full.accepted).toEqual([]);
	expect(full.excluded).toEqual([{ name: "same.jpg", position: 1, reason: "overLimit" }]);
	expect(read).toHaveBeenCalledTimes(1);
});

it("checks size at the byte limit and one over, reporting every excluded file", async () => {
	const item = prepareUpload({ front: file("a.jpg"), relationship: emptyRelationship() });
	const limit = (await new Response(uploadBody(item)).blob()).size;
	const batch = await reviewFronts(
		[file("a.txt", 1, "text/plain"), file("b.jpg", 11), file("bad.jpg", 1), file("a.jpg")],
		0,
		limit,
		async (f) => f.name !== "bad.jpg",
	);
	expect(batch.excluded.map((row) => row.reason)).toEqual(["notImage", "oversize", "unreadable"]);
	expect(batch.accepted.map((row) => row.position)).toEqual([4]);
	expect(withDetails(batch, emptyRelationship()).accepted).toHaveLength(1);
	expect(withDetails(batch, meeting).accepted).toHaveLength(0);
});

it("keeps ordered keys and the uncommitted suffix after an aborted second write", async () => {
	const batch = await reviewFronts(three, 0, 1024, readable);
	const keys = batch.accepted.map((row) => row.item.clientKey);
	expect(new Set(keys).size).toBe(3);
	expect(keys).toEqual([...keys].sort());
	const add = vi
		.fn(async (item: Upload) => item.clientKey)
		.mockResolvedValueOnce("first")
		.mockRejectedValueOnce(new Error("storage"));
	const partial = await queueFronts(batch, details, { add });
	expect(partial.failed).toBe(true);
	expect(partial.queued).toEqual([{ position: 1, name: "same.jpg" }]);
	expect(partial.accepted).toEqual(batch.accepted.slice(1));
	const done = await queueFronts(partial, details, { add });
	expect(done.accepted).toEqual([]);
	expect(done.queued.map((row) => row.position)).toEqual([1, 2, 3]);
	expect(add.mock.calls.map(([item]) => item.clientKey)).toEqual([
		keys[0],
		keys[1],
		keys[1],
		keys[2],
	]);
	for (const [item] of add.mock.calls) {
		expect(item.relationship).toEqual(meeting);
		expect(item.back).toBeUndefined();
		expect(item.portrait).toBeUndefined();
	}
});

it("cuts off the remainder when another tab fills the queue after review", async () => {
	const batch = await reviewFronts(three, 0, 1024, readable);
	const add = vi.fn().mockResolvedValueOnce("first").mockRejectedValueOnce(new QueueFull(200));
	const result = await queueFronts(batch, meeting, { add });
	expect(result.accepted).toEqual([]);
	expect(result.queued).toHaveLength(1);
	expect(result.excluded.map((row) => [row.position, row.reason])).toEqual([
		[2, "overLimit"],
		[3, "overLimit"],
	]);
	expect(add).toHaveBeenCalledTimes(2);
});

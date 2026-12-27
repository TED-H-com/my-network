import { expect, it } from "vitest";
import { googleLeaseFixture } from "../../../test/helpers/google-lease.ts";
import { readSetting } from "../domain/settings.ts";
import { queueReceive } from "./jobs.ts";
import { peopleApi } from "./people.ts";
import { runReceive } from "./receive.ts";
import { exclusiveGoogle } from "./sync.ts";

const { fixture, add, send, receive, link, questions } = googleLeaseFixture();
const malformed = { code: "upstream_failed", details: { reason: "malformed" } };
const resourceName = "people/lin";
const source = { type: "CONTACT", updateTime: "2026-05-01T12:00:00Z" };
const metadata = { sources: [source] };
const contact = { resourceName, etag: "v1", metadata };

it.each([
	["missing resource name", { resourceName: "", metadata: { deleted: true } }],
	["missing metadata", { resourceName, etag: "v1" }],
	[
		"non-list previous names",
		{ ...contact, metadata: { ...metadata, previousResourceNames: "people/old" } },
	],
	[
		"empty previous name on a tombstone",
		{ resourceName, metadata: { deleted: true, previousResourceNames: ["people/old", ""] } },
	],
	["missing etag", { resourceName, metadata }],
	["missing update time", { ...contact, metadata: { sources: [{ type: "CONTACT" }] } }],
	[
		"invalid update time",
		{ ...contact, metadata: { sources: [{ ...source, updateTime: "unknown" }] } },
	],
	["non-list phones", { ...contact, phoneNumbers: { value: "+886912345678" } }],
	["non-object email entry", { ...contact, emailAddresses: [null] }],
] as const)("rejects %s without checkpointing the preceding change", async (_, invalid) => {
	const { ctx, control } = fixture();
	const id = await add();
	await send();
	await receive();
	const original = await link(id);
	const before = await readSetting(ctx.db, "googleRun");
	const { person } = control.google.edit(original.resource_name, {
		nicknames: [{ value: "Dave" }],
	});
	control.enqueue({}, { value: { connections: [person, invalid], nextSyncToken: "later" } });
	const job = await queueReceive(ctx);
	const run = {
		...job,
		kind: "google_receive",
		attempt: 1,
		maxAttempts: 4,
		signal: new AbortController().signal,
	};
	await expect(exclusiveGoogle(ctx, () => runReceive(ctx, run, {}))).rejects.toMatchObject(
		malformed,
	);
	expect(await readSetting(ctx.db, "googleRun")).toEqual(before);
	expect(await link(id)).toEqual(original);
	expect(await questions()).toEqual([]);
});

it.each([
	["non-object response", null],
	["non-object status", { requestedResourceName: resourceName, person: contact, status: 0 }],
] as const)("rejects the whole batch lookup for a %s", async (_, invalid) => {
	const { ctx, control } = fixture();
	const name = "people/wang";
	const first = control.google.edit(name, { nicknames: [{ value: "Dave" }] });
	control.enqueue({}, { value: { responses: [first, invalid] } });
	await expect(peopleApi(ctx).get([name, resourceName])).rejects.toMatchObject(malformed);
	expect(control.requests.at(-1)).toMatchObject({
		path: "/v1/people:batchGet",
		responseStatus: 200,
	});
});

it("refuses to authenticate or delete unless the name is a single people resource", async () => {
	const { ctx, control } = fixture();
	const api = peopleApi(ctx);
	const count = control.requests.length;
	for (const name of ["lin", "people/", "people/lin/extra", "people/lin?query", "people/lin#part"])
		await expect(api.deleteContact(name)).rejects.toMatchObject(malformed);
	expect(control.requests).toHaveLength(count);
});

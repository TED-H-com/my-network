import { expect, it, vi } from "vitest";
import { googleFixture } from "../../../test/helpers/google.ts";

const google = googleFixture();

it("rejects empty and oversized batches before refreshing the token", async () => {
	const { connect, control } = google();
	const api = await connect();
	const count = control.requests.length;
	await expect(api.create([])).rejects.toMatchObject({ code: "bad_request" });
	await expect(api.update([])).rejects.toMatchObject({ code: "bad_request" });
	const names = Array.from({ length: 201 }, (_, i) => `people/c${i}`);
	await expect(api.get(names)).rejects.toMatchObject({ code: "bad_request" });
	expect(control.requests).toHaveLength(count);
	expect(await api.get(names.slice(0, 200))).toEqual(new Map());
	expect(control.requests.at(-1)).toMatchObject({
		method: "GET",
		path: "/v1/people:batchGet",
		responseStatus: 200,
	});
});

it("rejects a contact missing its etag instead of reporting it as deleted", async () => {
	const { connect, control } = google();
	const api = await connect();
	const resourceName = "people/c1";
	control.google.contacts.set(resourceName, {
		resourceName,
		names: [{ givenName: "David", familyName: "Wang" }],
	});
	await expect(api.get(["people/missing", resourceName])).rejects.toMatchObject({
		code: "upstream_failed",
		details: { reason: "malformed" },
	});
	expect(control.requests.filter((r) => r.path === "/v1/people:batchGet")).toHaveLength(1);
});

it("deletes the returned contact with an empty DELETE and reports a second delete as missing", async () => {
	const { connect, control } = google();
	const api = await connect();
	const name = "people/c42";
	control.google.edit(name, { names: [{ givenName: "Sam" }] });
	await api.deleteContact(name);
	expect(await api.lookup(name)).toBeNull();
	await expect(api.deleteContact(name)).rejects.toMatchObject({
		details: { status: 404, upstreamCode: "NOT_FOUND" },
	});
	expect(control.requests.filter((r) => r.path === "/v1/people/c42:deleteContact")).toMatchObject([
		{ method: "DELETE", responseStatus: 200 },
		{ method: "DELETE", responseStatus: 404 },
	]);
});

it("accepts the empty message of deleteContact in any layout and refuses any other body", async () => {
	const { connect } = google();
	const api = await connect();
	await api.authenticate();
	const fetch = vi.spyOn(globalThis, "fetch");
	try {
		for (const body of ["", "{}", "{\n}\n", " { } "]) {
			fetch.mockResolvedValueOnce(new Response(body, { status: 200 }));
			await expect(api.deleteContact("people/c1")).resolves.toBeUndefined();
		}
		for (const body of ['{"resourceName":"people/c1"}', "[]", "not json"]) {
			fetch.mockResolvedValueOnce(new Response(body, { status: 200 }));
			await expect(api.deleteContact("people/c1")).rejects.toMatchObject({
				code: "upstream_failed",
				details: { reason: "malformed" },
			});
		}
		expect(fetch).toHaveBeenCalledTimes(7);
	} finally {
		fetch.mockRestore();
	}
});

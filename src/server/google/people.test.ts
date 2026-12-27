import { expect, it } from "vitest";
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

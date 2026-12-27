import { expect, it } from "vitest";
import { googleFixture } from "../../../test/helpers/google.ts";
import { createTag } from "../domain/tags.ts";

const google = googleFixture();
const tag = (name: string) => createTag(google().ctx, { name, category: "industry" }, "owner");
const marker = (value: string) => ({ key: "myNetworkTag", value });

it("refuses to project a tag missing from the read-only directory", async () => {
	const { connect, control } = google();
	const api = await connect();
	const { id } = await tag("半導體");
	const groups = await api.labels();
	expect(() => groups.resources([id])).toThrowError(
		expect.objectContaining({ code: "upstream_failed", details: { reason: "malformed" } }),
	);
	expect(
		control.requests.filter((r) => r.path === "/v1/contactGroups").map((r) => r.method),
	).toEqual(["GET"]);
});

it("stops before writing a listed group with an invalid resource name", async () => {
	const { connect, control } = google();
	const api = await connect();
	const { id, name } = await tag("半導體");
	const group = control.google.addGroup(name);
	group.resourceName = "contactGroups/";
	await expect(api.labels([id])).rejects.toMatchObject({
		code: "upstream_failed",
		details: { reason: "malformed" },
	});
	expect(group.clientData).toEqual([]);
	expect(control.requests.at(-1)?.method).toBe("GET");
});

it("repairs an incomplete marker on a group listed without an etag", async () => {
	const { connect, control } = google();
	const api = await connect();
	const { id, name } = await tag("半導體");
	const other = { key: "region", value: "Taipei" };
	const group = control.google.addGroup(name, [other, { key: "myNetworkTag" }]);
	Reflect.deleteProperty(group, "etag");
	const groups = await api.labels([id]);
	expect(groups.resources([id])).toEqual([group.resourceName]);
	expect(group.clientData).toEqual([other, marker(id)]);
	expect(control.requests.at(-1)).toMatchObject({
		method: "PUT",
		path: `/v1/${group.resourceName}`,
		responseStatus: 200,
	});
});

it.each([
	{ status: 403, methods: ["GET", "PUT"] },
	{ status: 409, methods: ["GET", "PUT", "GET"] },
])(
	"preserves the original label on a failed rename (HTTP $status) without a target",
	async ({ status, methods }) => {
		const { connect, control } = google();
		const api = await connect();
		const { id } = await tag("半導體");
		const group = control.google.addGroup("晶片", [marker(id)]);
		await api.authenticate();
		control.enqueue({}, { status });
		await expect(api.labels([id])).rejects.toMatchObject({
			code: "upstream_failed",
			details: { status },
		});
		expect(group).toMatchObject({ name: "晶片", clientData: [marker(id)] });
		expect(control.requests.filter((r) => r.path.startsWith("/v1/")).map((r) => r.method)).toEqual(
			methods,
		);
	},
);

it("reassigns the old name instead of retiring it when a rename collides", async () => {
	const { connect, control } = google();
	const api = await connect();
	const moved = await tag("半導體");
	const reused = await tag("晶片");
	const original = control.google.addGroup(reused.name, [marker(moved.id)]);
	const target = control.google.addGroup(moved.name);
	const groups = await api.labels([moved.id, reused.id]);
	expect(original.clientData).toEqual([marker(reused.id)]);
	expect(target.clientData).toEqual([marker(moved.id)]);
	expect(groups.resources([reused.id])).toEqual([original.resourceName]);
	expect(groups.resources([moved.id])).toEqual([target.resourceName]);
});

it("stops a later batch if its tag appeared after reconciliation", async () => {
	const { connect, control } = google();
	const api = await connect();
	await api.labels([]);
	const { id } = await tag("半導體");
	await expect(api.labels([id])).rejects.toMatchObject({ code: "conflict" });
	expect(control.requests.filter((r) => r.path === "/v1/contactGroups")).toHaveLength(1);
});

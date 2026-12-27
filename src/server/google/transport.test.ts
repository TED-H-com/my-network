import { expect, it } from "vitest";
import { googleFixture } from "../../../test/helpers/google.ts";
import { endpoints } from "./transport.ts";

const google = googleFixture();

it("uses the production authorization, token, revocation and People URLs by default", () => {
	const { ctx } = google();
	ctx.config.googleTestOrigin = null;
	expect(endpoints(ctx)).toEqual({
		authorize: "https://accounts.google.com/o/oauth2/v2/auth",
		token: "https://oauth2.googleapis.com/token",
		revoke: "https://oauth2.googleapis.com/revoke",
		people: "https://people.googleapis.com/v1/",
	});
});

it.each([
	{ format: "status", error: { status: "FAILED_PRECONDITION" } },
	{
		format: "nested reason",
		error: { errors: [{ reason: "other" }, { reason: "failedPrecondition" }] },
	},
])("recognizes a failed precondition by $format without retrying", async ({ error }) => {
	const { connect, control } = google();
	const api = await connect();
	await api.authenticate();
	control.enqueue({ status: 400, value: { error } });
	await expect(api.get(["people/c1"])).rejects.toMatchObject({
		code: "upstream_failed",
		details: { status: 400, upstreamCode: "failedPrecondition", attempts: 1 },
	});
	expect(control.requests.filter((r) => r.path === "/v1/people:batchGet")).toHaveLength(1);
});

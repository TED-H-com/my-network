import type { Hono } from "hono";
import {
	jsonTextSchema,
	mergeRequestSchema,
	mergeResultSchema,
	organizationListSchema,
	organizationSaveSchema,
	organizationsQuerySchema,
	unmergeRequestSchema,
} from "../../../shared/api.ts";
import { organizationDetailSchema } from "../../../shared/model.ts";
import type { AppContext } from "../../context.ts";
import { readTransaction } from "../../db/util.ts";
import { mergeOrganizations, undoMergeOrganizations } from "../../domain/merge.ts";
import {
	deleteOrganization,
	getOrganization,
	listOrganizations,
	saveOrganization,
} from "../../domain/organizations.ts";
import { preferredScript } from "../../domain/people.ts";
import { checkMergeId, requireId } from "../../entity-ids.ts";
import { type AppEnv, ownerOnly } from "../auth.ts";

export function registerOrganizationsRoutes(app: Hono<AppEnv>, ctx: AppContext): void {
	app.get("/api/organizations", async (c) => {
		const query = organizationsQuerySchema.parse(c.req.query());
		const result = await listOrganizations(ctx.db, query, await preferredScript(ctx.db));
		return c.json(organizationListSchema.parse(result));
	});

	app.get("/api/organizations/:id", async (c) => {
		const id = requireId(c.req.param("id"), "Organisation");
		const result = await readTransaction(ctx.db, (tx) => getOrganization(tx, id));
		return c.json(organizationDetailSchema.parse(result));
	});

	app.post("/api/organizations", async (c) => {
		const input = organizationSaveSchema.parse(jsonTextSchema.parse(await c.req.text()));
		const result = await saveOrganization(ctx, null, input, c.get("principal").actor);
		ctx.events.publish({ type: "organization", organizationId: result.id });
		return c.json(organizationDetailSchema.parse(result), 201);
	});

	app.put("/api/organizations/:id", async (c) => {
		const input = organizationSaveSchema.parse(jsonTextSchema.parse(await c.req.text()));
		const result = await saveOrganization(
			ctx,
			requireId(c.req.param("id"), "Organisation"),
			input,
			c.get("principal").actor,
		);
		ctx.events.publish({ type: "organization", organizationId: result.id });
		return c.json(organizationDetailSchema.parse(result));
	});

	// Deleting cannot be undone (a merge can), so like tags and contacts it needs the owner.
	app.delete("/api/organizations/:id", ownerOnly, async (c) => {
		const organizationId = requireId(c.req.param("id"), "Organisation");
		await deleteOrganization(ctx, organizationId, c.get("principal").actor);
		ctx.events.publish({ type: "organization", organizationId });
		return c.body(null, 204);
	});

	app.post("/api/organizations/:id/merge", async (c) => {
		const { mergedId } = mergeRequestSchema.parse(jsonTextSchema.parse(await c.req.text()));
		const result = await mergeOrganizations(
			ctx,
			requireId(c.req.param("id"), "Organisation"),
			requireId(mergedId, "Organisation"),
			c.get("principal").actor,
		);
		ctx.events.publish({ type: "organization", organizationId: result.keptId });
		ctx.events.publish({ type: "organization", organizationId: result.mergedId });
		return c.json(mergeResultSchema.parse(result));
	});

	app.post("/api/organizations/:id/unmerge", async (c) => {
		const mergedId = requireId(c.req.param("id"), "Organisation");
		const { mergeId } = unmergeRequestSchema.parse(
			jsonTextSchema.parse((await c.req.text()) || "{}"),
		);
		checkMergeId(mergeId);
		const { keptId } = await undoMergeOrganizations(
			ctx,
			mergedId,
			c.get("principal").actor,
			mergeId,
		);
		ctx.events.publish({ type: "organization", organizationId: keptId });
		ctx.events.publish({ type: "organization", organizationId: mergedId });
		return c.json(mergeResultSchema.parse({ keptId, mergedId }));
	});
}

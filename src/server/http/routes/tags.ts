import type { Hono } from "hono";
import {
	bulkTagResultSchema,
	bulkTagSchema,
	jsonTextSchema,
	mergeRequestSchema,
	tagListSchema,
	tagSaveSchema,
	tagSuggestClearedSchema,
	tagSuggestionStatusSchema,
	tagSuggestQueuedSchema,
	tagSuggestRequestSchema,
	tagUpdateSchema,
} from "../../../shared/api.ts";
import { notFound } from "../../../shared/errors.ts";
import { isId } from "../../../shared/ids.ts";
import { tagSchema } from "../../../shared/model.ts";
import type { AppContext } from "../../context.ts";
import {
	clearFailedTagSuggestions,
	queueTagSuggestions,
	requireTagProvider,
	tagSuggestionStatus,
} from "../../domain/tag-suggest.ts";
import {
	bulkTag,
	createTag,
	deleteTag,
	listTags,
	mergeTags,
	updateTag,
} from "../../domain/tags.ts";
import { requireId } from "../../entity-ids.ts";
import { type AppEnv, ownerOnly } from "../auth.ts";

export function registerTagsRoutes(app: Hono<AppEnv>, ctx: AppContext): void {
	app.get("/api/tags", async (c) => c.json(tagListSchema.parse({ items: await listTags(ctx.db) })));

	app.post("/api/tags", async (c) => {
		const tag = tagSaveSchema.parse(jsonTextSchema.parse(await c.req.text()));
		const result = await createTag(ctx, tag, c.get("principal").actor);
		ctx.events.publish({ type: "tags" });
		return c.json(tagSchema.parse(result), 201);
	});

	app.put("/api/tags/:id", async (c) => {
		const tag = tagUpdateSchema.parse(jsonTextSchema.parse(await c.req.text()));
		const result = await updateTag(
			ctx,
			requireId(c.req.param("id"), "Tag"),
			tag,
			c.get("principal").actor,
		);
		ctx.events.publish({ type: "tags" });
		return c.json(tagSchema.parse(result));
	});

	app.delete("/api/tags/:id", ownerOnly, async (c) => {
		await deleteTag(ctx, requireId(c.req.param("id"), "Tag"), c.get("principal").actor);
		ctx.events.publish({ type: "tags" });
		return c.body(null, 204);
	});

	app.post("/api/tags/:id/merge", ownerOnly, async (c) => {
		const { mergedId } = mergeRequestSchema.parse(jsonTextSchema.parse(await c.req.text()));
		const result = await mergeTags(
			ctx,
			requireId(c.req.param("id"), "Tag"),
			requireId(mergedId, "Tag"),
			c.get("principal").actor,
		);
		ctx.events.publish({ type: "tags" });
		return c.json(tagSchema.parse(result));
	});

	app.post("/api/tags/bulk", async (c) => {
		const { personIds, tag, action } = bulkTagSchema.parse(
			jsonTextSchema.parse(await c.req.text()),
		);
		for (const id of personIds) requireId(id, "Person");
		const result = await bulkTag(ctx, personIds, tag, action, c.get("principal").actor);
		ctx.events.publish({ type: "tags" });
		for (const personId of result.changed) ctx.events.publish({ type: "person", personId });
		return c.json(bulkTagResultSchema.parse(result));
	});

	app.post("/api/tags/suggestions", async (c) => {
		const { personIds } = tagSuggestRequestSchema.parse(jsonTextSchema.parse(await c.req.text()));
		if (!personIds.every(isId)) {
			// The queue reports an unconfigured provider before looking up any people.
			await requireTagProvider(ctx);
			throw notFound("Person");
		}
		return c.json(tagSuggestQueuedSchema.parse(await queueTagSuggestions(ctx, personIds)));
	});

	app.get("/api/tags/suggestions", async (c) =>
		c.json(tagSuggestionStatusSchema.parse(await tagSuggestionStatus(ctx.db))),
	);

	app.delete("/api/tags/suggestions/failed", async (c) => {
		const cleared = await clearFailedTagSuggestions(ctx.db);
		return c.json(tagSuggestClearedSchema.parse({ cleared }));
	});
}

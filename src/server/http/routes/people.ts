import type { Hono } from "hono";
import {
	contactedSchema,
	deletePersonSchema,
	duplicateScanSchema,
	jsonTextSchema,
	mergeRequestSchema,
	mergeResultSchema,
	peopleQuerySchema,
	personListSchema,
	roleMergeResultSchema,
	roleMergeSchema,
	roleUndoSchema,
	selfSchema,
	tagSuggestionOutcomeSchema,
	unmergeRequestSchema,
} from "../../../shared/api.ts";
import { personSaveSchema } from "../../../shared/edit.ts";
import { type PersonDetail, personDetailSchema } from "../../../shared/model.ts";
import type { AppContext } from "../../context.ts";
import { readTransaction } from "../../db/util.ts";
import {
	cancelDuplicateScan,
	getDuplicateScan,
	latestDuplicateScan,
	startDuplicateScan,
} from "../../domain/duplicate-scan.ts";
import { archivePerson, deletePerson, restorePerson } from "../../domain/lifecycle.ts";
import {
	mergeIdentities,
	mergePeople,
	undoMergeIdentities,
	undoMergePeople,
} from "../../domain/merge.ts";
import { getPerson, getSelf, listPeople, markContacted, savePerson } from "../../domain/people.ts";
import { suggestTagsForPerson } from "../../domain/tag-suggest.ts";
import { stoppedLinks } from "../../google/sync.ts";
import { type AppEnv, ownerOnly } from "../auth.ts";

/** Only the owner sees stopped Google links and counts that include archived cards. */
async function personDetail(ctx: AppContext, person: PersonDetail, owner: boolean) {
	if (owner) {
		const counts = await ctx.db
			.selectFrom("card")
			.select(["introducer_person_id", (eb) => eb.fn.countAll().as("count")])
			.where("person_id", "=", person.id)
			.where("introducer_person_id", "is not", null)
			.groupBy("introducer_person_id")
			.execute();
		if (counts.length)
			person.introducerCounts = Object.fromEntries(
				counts.map((row) => [row.introducer_person_id, Number(row.count)]),
			);
		const stopped = await stoppedLinks(ctx.db)
			.select("resource_name")
			.where("person_id", "=", person.id)
			.executeTakeFirst();
		if (stopped) person.googleStoppedResourceName = stopped.resource_name;
	}
	return personDetailSchema.parse(person);
}

export function registerPeopleRoutes(app: Hono<AppEnv>, ctx: AppContext): void {
	app.get("/api/people", async (c) => {
		const query = peopleQuerySchema.parse(c.req.query());
		return c.json(personListSchema.parse(await listPeople(ctx, query)));
	});

	app.get("/api/people/:id", async (c) =>
		c.json(
			await personDetail(
				ctx,
				await readTransaction(ctx.db, (tx) => getPerson(tx, c.req.param("id"))),
				c.get("principal").kind === "session",
			),
		),
	);

	app.get("/api/self", async (c) => c.json(selfSchema.parse({ person: await getSelf(ctx.db) })));

	app.post("/api/people", async (c) => {
		const input = personSaveSchema.parse(jsonTextSchema.parse(await c.req.text()));
		const person = await savePerson(ctx, null, input, c.get("principal").actor);
		ctx.events.publish({ type: "person", personId: person.id });
		return c.json(personDetailSchema.parse(person), 201);
	});

	app.put("/api/people/:id", async (c) => {
		const input = personSaveSchema.parse(jsonTextSchema.parse(await c.req.text()));
		const person = await savePerson(ctx, c.req.param("id"), input, c.get("principal").actor);
		ctx.events.publish({ type: "person", personId: person.id });
		return c.json(await personDetail(ctx, person, c.get("principal").kind === "session"));
	});

	app.post("/api/people/:id/contacted", async (c) => {
		const { date, followup } = contactedSchema.parse(
			jsonTextSchema.parse((await c.req.text()) || "{}"),
		);
		const person = await markContacted(
			ctx,
			c.req.param("id"),
			date ?? null,
			c.get("principal").actor,
			followup,
		);
		ctx.events.publish({ type: "person", personId: person.id });
		return c.json(await personDetail(ctx, person, c.get("principal").kind === "session"));
	});

	for (const [action, change] of [
		["archive", archivePerson],
		["restore", restorePerson],
	] as const) {
		app.post(`/api/people/:id/${action}`, async (c) => {
			const personId = c.req.param("id");
			await change(ctx, personId, c.get("principal").actor);
			ctx.events.publish({ type: "person", personId });
			return c.json(
				await personDetail(
					ctx,
					await getPerson(ctx.db, personId),
					c.get("principal").kind === "session",
				),
			);
		});
	}

	app.delete("/api/people/:id", ownerOnly, async (c) => {
		const personId = c.req.param("id");
		const input = deletePersonSchema.parse(jsonTextSchema.parse((await c.req.text()) || "{}"));
		await deletePerson(ctx, personId, input, c.get("principal").actor);
		ctx.events.publish({ type: "person", personId });
		ctx.events.publish({ type: "review" });
		return c.body(null, 204);
	});

	app.post("/api/people/:id/identities/:roleId/merge", async (c) => {
		const { mergedId, baseUpdatedAt } = roleMergeSchema.parse(
			jsonTextSchema.parse(await c.req.text()),
		);
		const result = await mergeIdentities(
			ctx,
			c.req.param("id"),
			c.req.param("roleId"),
			mergedId,
			c.get("principal").actor,
			baseUpdatedAt,
		);
		return c.json(roleMergeResultSchema.parse(result));
	});

	app.post("/api/people/:id/identities/:roleId/unmerge", async (c) => {
		const { baseUpdatedAt, mergeId } = roleUndoSchema.parse(
			jsonTextSchema.parse(await c.req.text()),
		);
		const result = await undoMergeIdentities(
			ctx,
			c.req.param("id"),
			c.req.param("roleId"),
			c.get("principal").actor,
			baseUpdatedAt,
			mergeId,
		);
		return c.json(roleMergeResultSchema.parse(result));
	});

	app.post("/api/people/:id/merge", async (c) => {
		const { mergedId } = mergeRequestSchema.parse(jsonTextSchema.parse(await c.req.text()));
		const result = await mergePeople(ctx, c.req.param("id"), mergedId, c.get("principal").actor);
		ctx.events.publish({ type: "person", personId: result.keptId });
		ctx.events.publish({ type: "person", personId: mergedId });
		ctx.events.publish({ type: "review" });
		return c.json(mergeResultSchema.parse(result));
	});

	app.post("/api/people/:id/unmerge", async (c) => {
		const mergedId = c.req.param("id");
		const { mergeId } = unmergeRequestSchema.parse(
			jsonTextSchema.parse((await c.req.text()) || "{}"),
		);
		const { keptId, ...result } = await undoMergePeople(
			ctx,
			mergedId,
			c.get("principal").actor,
			mergeId,
		);
		ctx.events.publish({ type: "person", personId: keptId });
		ctx.events.publish({ type: "person", personId: mergedId });
		ctx.events.publish({ type: "review" });
		return c.json(mergeResultSchema.parse({ keptId, mergedId, ...result }));
	});

	const scanPath = "/api/people/duplicates/scan";
	app.post(scanPath, async (c) =>
		c.json(duplicateScanSchema.parse(await startDuplicateScan(ctx)), 202),
	);
	app.get(scanPath, async (c) => {
		const id = c.req.query("id");
		const scan =
			id === undefined ? await latestDuplicateScan(ctx.db) : await getDuplicateScan(ctx.db, id);
		return c.json(duplicateScanSchema.nullable().parse(scan));
	});
	app.post(`${scanPath}/:id/cancel`, async (c) =>
		c.json(duplicateScanSchema.parse(await cancelDuplicateScan(ctx, c.req.param("id")))),
	);

	app.post("/api/people/:id/tag-suggestions", async (c) => {
		const { signal } = c.req.raw;
		try {
			const result = await suggestTagsForPerson(ctx, c.req.param("id"), { signal });
			return c.json(tagSuggestionOutcomeSchema.parse(result));
		} catch (error) {
			if (signal.aborted) return new Response(null, { status: 499 });
			throw error;
		}
	});
}

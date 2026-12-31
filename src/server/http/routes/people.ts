import type { Hono } from "hono";
import {
	contactedSchema,
	deletePersonResultSchema,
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
	wordingRequestSchema,
} from "../../../shared/api.ts";
import { type PersonSave, personSaveSchema } from "../../../shared/edit.ts";
import { badRequest } from "../../../shared/errors.ts";
import { isId } from "../../../shared/ids.ts";
import { type PersonDetail, personDetailSchema } from "../../../shared/model.ts";
import type { AppContext } from "../../context.ts";
import type { Queryable } from "../../db/schema.ts";
import { readTransaction } from "../../db/util.ts";
import {
	cancelDuplicateScan,
	getDuplicateScan,
	latestDuplicateScan,
	startDuplicateScan,
} from "../../domain/duplicate-scan.ts";
import { suggestWording } from "../../domain/followup-wording.ts";
import { archivePerson, deletePerson, restorePerson } from "../../domain/lifecycle.ts";
import {
	mergeIdentities,
	mergePeople,
	undoMergeIdentities,
	undoMergePeople,
} from "../../domain/merge.ts";
import { listPage } from "../../domain/name-groups.ts";
import {
	getPerson,
	getSelf,
	listPeople,
	persistPerson,
	recordContact,
	savePerson,
} from "../../domain/people.ts";
import { suggestTagsForPerson } from "../../domain/tag-suggest.ts";
import {
	checkMergeId,
	checkOrganizationId,
	mergePersonId,
	mergeRoleId,
	requireId,
	validPeopleFilters,
} from "../../entity-ids.ts";
import { isReset } from "../../google/reset.ts";
import { stoppedLinks } from "../../google/sync.ts";
import { type AppEnv, ownerOnly, rejectCrossSite } from "../auth.ts";

/** Only the owner sees stopped Google links and counts that include archived cards. */
async function personDetail(db: Queryable, person: PersonDetail, owner: boolean) {
	if (owner) {
		const counts = await db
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
		const stopped = await stoppedLinks(db)
			.select(["resource_name", "baseline_json"])
			.where("person_id", "=", person.id)
			.executeTakeFirst();
		if (stopped) {
			person.googleStoppedResourceName = stopped.resource_name;
			person.googleSyncCleared = isReset(stopped.baseline_json);
		}
	}
	return personDetailSchema.parse(person);
}

function checkEdit(edit: PersonSave["edit"]) {
	if (edit.avatarFaceId !== null && !isId(edit.avatarFaceId))
		throw badRequest("The chosen avatar is not a confirmed face of this person");
	for (const role of edit.identities) {
		checkOrganizationId(role.organizationId);
		if (!role.cardIds.every(isId)) throw badRequest("A linked card does not exist");
	}
}

export function registerPeopleRoutes(app: Hono<AppEnv>, ctx: AppContext): void {
	app.get("/api/people", async (c) => {
		const query = peopleQuerySchema.parse(c.req.query());
		if (!validPeopleFilters(query)) return c.json(listPage([], query));
		return c.json(personListSchema.parse(await listPeople(ctx, query)));
	});

	const readDetail = (id: string, owner: boolean) =>
		readTransaction(ctx.db, async (tx) => personDetail(tx, await getPerson(tx, id), owner));

	app.get("/api/people/:id", async (c) => {
		const id = requireId(c.req.param("id"), "Person");
		return c.json(await readDetail(id, c.get("principal").kind === "session"));
	});

	app.get("/api/self", async (c) => c.json(selfSchema.parse({ person: await getSelf(ctx.db) })));

	app.post("/api/people", async (c) => {
		const input = personSaveSchema.parse(jsonTextSchema.parse(await c.req.text()));
		checkEdit(input.edit);
		const person = await savePerson(ctx, null, input, c.get("principal").actor);
		ctx.events.publish({ type: "person", personId: person.id });
		return c.json(personDetailSchema.parse(person), 201);
	});

	app.put("/api/people/:id", async (c) => {
		const input = personSaveSchema.parse(jsonTextSchema.parse(await c.req.text()));
		checkEdit(input.edit);
		const id = await persistPerson(
			ctx,
			requireId(c.req.param("id"), "Person"),
			input,
			c.get("principal").actor,
		);
		const person = await readDetail(id, c.get("principal").kind === "session");
		ctx.events.publish({ type: "person", personId: person.id });
		return c.json(person);
	});

	app.post("/api/people/:id/contacted", async (c) => {
		const { date, followup } = contactedSchema.parse(
			jsonTextSchema.parse((await c.req.text()) || "{}"),
		);
		const id = requireId(c.req.param("id"), "Person");
		await recordContact(ctx, id, date ?? null, c.get("principal").actor, followup);
		const person = await readDetail(id, c.get("principal").kind === "session");
		ctx.events.publish({ type: "person", personId: person.id });
		return c.json(person);
	});

	for (const [action, change] of [
		["archive", archivePerson],
		["restore", restorePerson],
	] as const) {
		app.post(`/api/people/:id/${action}`, async (c) => {
			const personId = requireId(c.req.param("id"), "Person");
			await change(ctx, personId, c.get("principal").actor);
			ctx.events.publish({ type: "person", personId });
			return c.json(await readDetail(personId, c.get("principal").kind === "session"));
		});
	}

	app.delete("/api/people/:id", ownerOnly, async (c) => {
		const input = deletePersonSchema.parse(jsonTextSchema.parse((await c.req.text()) || "{}"));
		const personId = requireId(c.req.param("id"), "Person");
		const googleStopped = await deletePerson(ctx, personId, input, c.get("principal").actor);
		ctx.events.publish({ type: "person", personId });
		ctx.events.publish({ type: "review" });
		return c.json(deletePersonResultSchema.parse({ googleStopped }));
	});

	registerMergeRoutes(app, ctx);
	registerScanRoutes(app, ctx);
}

function registerMergeRoutes(app: Hono<AppEnv>, ctx: AppContext) {
	app.post("/api/people/:id/identities/:roleId/merge", async (c) => {
		const { mergedId, baseUpdatedAt } = roleMergeSchema.parse(
			jsonTextSchema.parse(await c.req.text()),
		);
		const result = await mergeIdentities(
			ctx,
			mergePersonId(c.req.param("id")),
			mergeRoleId(c.req.param("roleId"), "merge"),
			mergeRoleId(mergedId, "merge"),
			c.get("principal").actor,
			baseUpdatedAt,
		);
		return c.json(roleMergeResultSchema.parse(result));
	});

	app.post("/api/people/:id/identities/:roleId/unmerge", async (c) => {
		const { baseUpdatedAt, mergeId } = roleUndoSchema.parse(
			jsonTextSchema.parse(await c.req.text()),
		);
		checkMergeId(mergeId);
		const result = await undoMergeIdentities(
			ctx,
			mergePersonId(c.req.param("id")),
			mergeRoleId(c.req.param("roleId"), "unmerge"),
			c.get("principal").actor,
			baseUpdatedAt,
			mergeId,
		);
		return c.json(roleMergeResultSchema.parse(result));
	});

	app.post("/api/people/:id/merge", async (c) => {
		const { mergedId } = mergeRequestSchema.parse(jsonTextSchema.parse(await c.req.text()));
		const result = await mergePeople(
			ctx,
			mergePersonId(c.req.param("id")),
			mergePersonId(mergedId),
			c.get("principal").actor,
		);
		ctx.events.publish({ type: "person", personId: result.keptId });
		ctx.events.publish({ type: "person", personId: mergedId });
		ctx.events.publish({ type: "review" });
		return c.json(mergeResultSchema.parse(result));
	});

	app.post("/api/people/:id/unmerge", async (c) => {
		const mergedId = mergePersonId(c.req.param("id"));
		const { mergeId } = unmergeRequestSchema.parse(
			jsonTextSchema.parse((await c.req.text()) || "{}"),
		);
		checkMergeId(mergeId);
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
}

function registerScanRoutes(app: Hono<AppEnv>, ctx: AppContext) {
	const scanPath = "/api/people/duplicates/scan";
	app.post(scanPath, async (c) =>
		c.json(duplicateScanSchema.parse(await startDuplicateScan(ctx)), 202),
	);
	app.get(scanPath, async (c) => {
		const id = c.req.query("id");
		const scan =
			id === undefined
				? await latestDuplicateScan(ctx.db)
				: await getDuplicateScan(ctx.db, requireId(id, "Job"));
		return c.json(duplicateScanSchema.nullable().parse(scan));
	});
	app.post(`${scanPath}/:id/cancel`, async (c) =>
		c.json(
			duplicateScanSchema.parse(
				await cancelDuplicateScan(ctx, requireId(c.req.param("id"), "Job")),
			),
		),
	);

	app.post("/api/followup/wording", ownerOnly, rejectCrossSite, async (c) => {
		const input = wordingRequestSchema.parse(jsonTextSchema.parse(await c.req.text()));
		const { signal } = c.req.raw;
		try {
			return c.json(await suggestWording(ctx, input, signal, c.req.header("X-AI-Destination")));
		} catch (error) {
			if (signal.aborted) return new Response(null, { status: 499 });
			throw error;
		}
	});

	app.post("/api/people/:id/tag-suggestions", async (c) => {
		const { signal } = c.req.raw;
		try {
			const result = await suggestTagsForPerson(ctx, requireId(c.req.param("id"), "Person"), {
				signal,
			});
			return c.json(tagSuggestionOutcomeSchema.parse(result));
		} catch (error) {
			if (signal.aborted) return new Response(null, { status: 499 });
			throw error;
		}
	});
}

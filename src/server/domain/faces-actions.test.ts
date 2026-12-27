import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { embedding, insertFace } from "../../../test/helpers/faces.ts";
import { person } from "../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { Hold, readsTable } from "../../../test/helpers/staging.ts";
import { applyFaceDecision, matchFace, rejectFace, setAvatar, unassignFace } from "./faces.ts";
import { mergePeople } from "./merge.ts";
import { getPerson, savePerson } from "./people.ts";

describe("direct face decisions", () => {
	let runtime: TestRuntime;
	let wang: string;
	let lin: string;
	const vector = embedding({ 1: 1 });
	const actor = "token:scanner";
	beforeEach(async () => {
		runtime = await createTestRuntime();
		const add = async (local: string) =>
			(
				await savePerson(
					runtime.ctx,
					null,
					{ edit: person({ local }), baseUpdatedAt: null },
					"owner",
				)
			).id;
		wang = await add("王大明");
		lin = await add("林小美");
	});
	afterEach(async () => {
		await runtime.dispose();
	});

	it("moves a face and clears the former avatar together, rolling back an invalid move", async () => {
		const { ctx } = runtime;
		const faceId = await insertFace(ctx, vector, { personId: wang });
		await setAvatar(ctx, wang, faceId, "owner");
		const assign = (personId: string) =>
			applyFaceDecision(ctx, faceId, { action: "assign", personId }, actor);
		await expect(assign("missing")).rejects.toMatchObject({ code: "not_found" });
		expect(await getPerson(ctx.db, wang)).toMatchObject({
			avatarFaceId: faceId,
			faces: [{ id: faceId }],
		});
		await assign(lin);
		expect(await getPerson(ctx.db, wang)).toMatchObject({ avatarFaceId: null, faces: [] });
		expect((await getPerson(ctx.db, lin)).faces).toMatchObject([{ id: faceId }]);
		const log = await ctx.db
			.selectFrom("change_log")
			.select(["action", "actor", "group_id"])
			.where("entity_id", "=", faceId)
			.orderBy("id")
			.execute();
		expect(log).toMatchObject([
			{ action: "unassign", actor },
			{ action: "assign", actor },
		]);
		expect(log[0]?.group_id).toBe(log[1]?.group_id);
		await applyFaceDecision(ctx, faceId, { action: "unassign" }, actor);
		expect((await getPerson(ctx.db, lin)).faces).toEqual([]);
	});

	it("refuses a merged target without losing the current face or avatar", async () => {
		const { ctx } = runtime;
		await mergePeople(ctx, wang, lin, "owner");
		const faceId = await insertFace(ctx, vector, { personId: wang });
		await setAvatar(ctx, wang, faceId, actor);
		await expect(
			applyFaceDecision(ctx, faceId, { action: "assign", personId: lin }, actor),
		).rejects.toMatchObject({ code: "conflict" });
		expect(await getPerson(ctx.db, wang)).toMatchObject({
			avatarFaceId: faceId,
			faces: [{ id: faceId }],
		});
		expect(
			await ctx.db.selectFrom("change_log").selectAll().where("entity_id", "=", faceId).execute(),
		).toEqual([]);
	});

	it("leaves an unclaimed face untouched on unassign or empty rejection", async () => {
		const { ctx } = runtime;
		const faceId = await insertFace(ctx, vector);
		await expect(
			applyFaceDecision(ctx, faceId, { action: "reject", personIds: [] }, actor),
		).rejects.toMatchObject({ code: "bad_request" });
		expect(await applyFaceDecision(ctx, faceId, { action: "unassign" }, actor)).toEqual([]);
		expect(await ctx.db.selectFrom("face_rejection").selectAll().execute()).toEqual([]);
		expect(
			await ctx.db.selectFrom("change_log").selectAll().where("entity_id", "=", faceId).execute(),
		).toEqual([]);
	});

	it("does not undo a reassignment made while unassign was reading the face", async () => {
		const { ctx } = runtime;
		const faceId = await insertFace(ctx, vector, { personId: wang });
		const hold = new Hold(readsTable("face"));
		const removing = unassignFace(
			ctx.db.withPlugin(hold),
			ctx.now().toISOString(),
			faceId,
			{ actor },
			wang,
		);
		await hold.reached;
		try {
			await applyFaceDecision(ctx, faceId, { action: "assign", personId: lin }, "owner");
		} finally {
			hold.release();
		}
		await expect(removing).rejects.toMatchObject({ code: "conflict" });
		expect((await getPerson(ctx.db, lin)).faces).toMatchObject([{ id: faceId }]);
		expect(
			await ctx.db.selectFrom("change_log").selectAll().where("actor", "=", actor).execute(),
		).toEqual([]);
	});

	it("adds only new rejections and gives a standalone decision its own history group", async () => {
		const { ctx } = runtime;
		const faceId = await insertFace(ctx, vector);
		await applyFaceDecision(ctx, faceId, { action: "reject", personIds: [wang] }, actor);
		await ctx.db
			.transaction()
			.execute((tx) => rejectFace(tx, ctx.now().toISOString(), faceId, [wang, lin], { actor }));
		const rows = await ctx.db
			.selectFrom("face_rejection")
			.select("person_id")
			.where("face_id", "=", faceId)
			.execute();
		expect(rows.map((row) => row.person_id).sort()).toEqual([wang, lin].sort());
		const history = await ctx.db
			.selectFrom("change_log")
			.select("group_id")
			.where("entity_id", "=", faceId)
			.execute();
		expect(new Set(history.map((row) => row.group_id)).size).toBe(2);
	});

	it("rolls back unassign, rejection, avatar and history if matching fails", async () => {
		const { ctx } = runtime;
		const faceId = await insertFace(ctx, vector, { personId: wang });
		await setAvatar(ctx, wang, faceId, actor);
		// Reading this damaged embedding fails when the rejection refreshes suggestions.
		await ctx.db
			.updateTable("face")
			.set({ embedding: Buffer.alloc(0) })
			.where("id", "=", faceId)
			.execute();
		await expect(
			applyFaceDecision(ctx, faceId, { action: "unassign", rejectPersonId: wang }, actor),
		).rejects.toThrow("A stored face embedding has the wrong length");
		expect(await getPerson(ctx.db, wang)).toMatchObject({
			avatarFaceId: faceId,
			faces: [{ id: faceId, personId: wang }],
		});
		expect(await ctx.db.selectFrom("face_rejection").selectAll().execute()).toEqual([]);
		expect(
			await ctx.db.selectFrom("change_log").selectAll().where("entity_id", "=", faceId).execute(),
		).toEqual([]);
	});

	it("validates the entire rejection, keeps other matches and logs the actor", async () => {
		const { ctx } = runtime;
		await insertFace(ctx, vector, { personId: wang });
		await insertFace(ctx, vector, { personId: lin });
		const faceId = await insertFace(ctx, vector);
		const reject = (personIds: string[]) =>
			applyFaceDecision(ctx, faceId, { action: "reject", personIds }, actor);
		await expect(reject([wang, "missing"])).rejects.toMatchObject({ code: "not_found" });
		expect(await matchFace(ctx.db, faceId)).toHaveLength(2);
		await reject([wang, wang]);
		expect(await matchFace(ctx.db, faceId)).toMatchObject([{ personId: lin }]);
		const log = await ctx.db
			.selectFrom("change_log")
			.select(["action", "actor", "after_json"])
			.where("entity_id", "=", faceId)
			.execute();
		expect(log).toEqual([
			{ action: "reject", actor, after_json: JSON.stringify({ personIds: [wang] }) },
		]);
	});
});

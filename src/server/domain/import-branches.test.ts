import { expect, it } from "vitest";
import { person } from "../../../test/helpers/people.ts";
import { createTestRuntime } from "../../../test/helpers/runtime.ts";
import { Hold, readsTable } from "../../../test/helpers/staging.ts";
import { parseImportFile } from "../import/index.ts";
import { applyImport, previewImport, saveImportContact } from "./import.ts";
import { deletePerson } from "./lifecycle.ts";
import { savePerson } from "./people.ts";
import { readSetting } from "./settings.ts";

it("imports a Tags cell holding a quarter of a million copies of one name as one tag", async ({
	onTestFinished,
}) => {
	const runtime = await createTestRuntime();
	onTestFinished(() => runtime.dispose());
	const { ctx } = runtime;
	// More entries than a call accepts as arguments.
	const bytes = Buffer.from(`Name,Tags\n王大明,${"展覽;".repeat(250_000)}`);
	const { fileSha256 } = await previewImport(ctx, bytes);
	const report = await applyImport(
		ctx,
		bytes,
		{ fileSha256, decisions: [{ position: 1, action: "new" }] },
		"owner",
	);
	expect(report).toEqual({
		created: [{ position: 1, personId: expect.any(String) }],
		merged: [],
		skipped: [],
		failed: [],
	});
	const tags = await ctx.db.selectFrom("tag").select(["name", "category"]).execute();
	expect(tags).toEqual([{ name: "展覽", category: "custom" }]);
	const links = await ctx.db.selectFrom("person_tag").select("person_id").execute();
	expect(links).toEqual([{ person_id: report.created[0]?.personId }]);
});

it("rejects 201 tags on CSV, Google CSV and vCard without creating links", async ({
	onTestFinished,
}) => {
	const rt = await createTestRuntime();
	onTestFinished(() => rt.dispose());
	const names = Array.from({ length: 201 }, (_, i) => `Topic${i}`);
	for (const data of [
		`Name,Tags\nAna,${names.join(";")}`,
		`Given Name,Group Membership\nBen,${names.join(" ::: ")}`,
		`BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Cam\r\nCATEGORIES:${names.join(",")}\r\nEND:VCARD\r\n`,
	]) {
		const bytes = Buffer.from(data);
		const preview = await previewImport(rt.ctx, bytes);
		expect(preview.contacts[0]?.counts.tags).toBe(201);
		const result = await applyImport(
			rt.ctx,
			bytes,
			{ fileSha256: preview.fileSha256, decisions: [{ position: 1, action: "new" }] },
			"owner",
		);
		expect(result.failed).toHaveLength(1);
		expect(result.created).toHaveLength(0);
	}
	expect(await rt.ctx.db.selectFrom("person_tag").selectAll().execute()).toEqual([]);
});

it("reports a contact with more distinct tags than a person holds and imports the next row", async ({
	onTestFinished,
}) => {
	const runtime = await createTestRuntime();
	onTestFinished(() => runtime.dispose());
	const { ctx } = runtime;
	const many = Array.from({ length: 250_000 }, (_, i) => `t${i}`).join(";");
	const bytes = Buffer.from(`Name,Tags\n王大明,${many}\n李小華,展覽`);
	const { fileSha256 } = await previewImport(ctx, bytes);
	const decisions = [1, 2].map((position) => ({ position, action: "new" as const }));
	const report = await applyImport(ctx, bytes, { fileSha256, decisions }, "owner");
	expect(report).toEqual({
		created: [{ position: 2, personId: expect.any(String) }],
		merged: [],
		skipped: [],
		failed: [
			{
				position: 1,
				message: "Invalid contact field tags: Too big: expected array to have <=200 items",
			},
		],
	});
	const people = await ctx.db.selectFrom("person").select(["id", "name_local"]).execute();
	expect(people).toEqual([{ id: report.created[0]?.personId, name_local: "李小華" }]);
	const tags = await ctx.db.selectFrom("tag").select("name").execute();
	expect(tags).toEqual([{ name: "展覽" }]);
});

it("reports a vanished import target before validating an oversized tag", async ({
	onTestFinished,
}) => {
	const at = "2026-12-26T09:00:00.000Z";
	const runtime = await createTestRuntime({}, { now: () => new Date(at) });
	onTestFinished(() => runtime.dispose());
	const { ctx } = runtime;
	const { db } = ctx;
	const target = await savePerson(
		ctx,
		null,
		{ edit: person({ local: "王大明" }), baseUpdatedAt: null },
		"owner",
	);
	const [contact] = parseImportFile(Buffer.from(`Name,Tags\n王大明,${"展".repeat(61)}`)).contacts;
	expect.assert(contact);
	// The exported single-contact operation accepts a database or a transaction.
	// Hold the active-status result after following the target's merge chain.
	const readsPerson = readsTable("person");
	let reads = 0;
	const hold = new Hold((node) => readsPerson(node) && ++reads === 2);
	const saving = saveImportContact(
		db.withPlugin(hold),
		contact,
		target.id,
		"owner",
		await readSetting(db, "preferences"),
		ctx.now(),
		ctx.config.timeZone,
	);
	await hold.reached;
	try {
		await deletePerson(ctx, target.id, { deleteCards: true }, "owner");
	} finally {
		hold.release();
	}
	await expect(saving).rejects.toMatchObject({ code: "not_found", message: "Person not found" });
	expect(await db.selectFrom("person").selectAll().execute()).toEqual([]);
	expect(await db.selectFrom("tag").selectAll().execute()).toEqual([]);
	expect(await db.selectFrom("review_item").selectAll().execute()).toEqual([]);
	expect(await db.selectFrom("change_log").selectAll().execute()).toEqual([
		{
			id: expect.any(String),
			group_id: expect.any(String),
			entity_type: "person",
			entity_id: target.id,
			action: "delete",
			before_json: null,
			after_json: JSON.stringify({ cards: 0, cardsDeleted: true }),
			actor: "owner",
			created_at: at,
		},
	]);
});

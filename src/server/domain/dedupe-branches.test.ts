import { afterEach, beforeEach, expect, it } from "vitest";
import { contact, person } from "../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { bilingual } from "../../shared/bilingual.ts";
import type { ContactEdit } from "../../shared/edit.ts";
import { findCandidateBatch, findPersonCandidates, probeFromDetail } from "./dedupe.ts";
import { applyImport, previewImport } from "./import.ts";
import { savePerson } from "./people.ts";

let runtime: TestRuntime;
beforeEach(async () => {
	runtime = await createTestRuntime();
});
afterEach(async () => runtime.dispose());

const region = { defaultRegion: "TW" } as const;
const add = (local: string, contacts: ContactEdit[] = []) =>
	savePerson(
		runtime.ctx,
		null,
		{ edit: person({ local }, { contacts }), baseUpdatedAt: null },
		"owner",
	);

it("matches a stored Latin-only email against another person's address", async () => {
	const other = await add("王大明", [contact("email", "david@example.com")]);
	const source = await add("王先生", [contact("email", "", { valueLatin: "David@Example.com" })]);
	expect(await findPersonCandidates(runtime.ctx.db, probeFromDetail(source), region)).toEqual([
		{ personId: other.id, reasons: ["email"], score: 0.9, faceSimilarity: null },
	]);
});

it("caps common-name evidence at 200 people per probe without crowding out another name", async () => {
	const { ctx } = runtime;
	const bytes = Buffer.from(`Name\n${"王大明\n".repeat(201)}`);
	const { fileSha256, contacts } = await previewImport(ctx, bytes);
	const { created } = await applyImport(
		ctx,
		bytes,
		{
			fileSha256,
			decisions: contacts.map(({ position }) => ({ position, action: "new" })),
		},
		"owner",
	);
	const namesakes = new Set(created.map(({ personId }) => personId));
	expect(namesakes.size).toBe(201);
	const lin = await add("林小美");
	const [common, rare] = await findCandidateBatch(
		ctx.db,
		["王大明", "林小美"].map((local) => ({
			name: bilingual(local),
			contacts: [],
			organizations: [],
		})),
		{ ...region, limit: 201 },
	);
	// Which 200 rows are read first depends on the database.
	expect.assert(common);
	expect(new Set(common.map((row) => row.personId)).size).toBe(200);
	expect(common).toHaveLength(200);
	for (const row of common) {
		expect(namesakes.has(row.personId)).toBe(true);
		expect(row.reasons).toEqual(["name"]);
	}
	expect(rare).toEqual([{ personId: lin.id, reasons: ["name"], score: 0.5, faceSimilarity: null }]);
});

it("orders equally strong face matches by person id before applying the limit", async () => {
	const first = await add("林小美");
	const second = await add("王大明");
	const faceMatches = new Map([
		[second.id, 0.7],
		[first.id, 0.7],
	]);
	expect(
		await findPersonCandidates(
			runtime.ctx.db,
			{ name: bilingual(), contacts: [], organizations: [] },
			{ ...region, faceMatches, limit: 1 },
		),
	).toEqual([{ personId: first.id, reasons: ["face"], score: 0.7, faceSimilarity: 0.7 }]);
});

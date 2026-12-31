import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { contact, identity, person } from "../../../test/helpers/people.ts";
import { createTestRuntime } from "../../../test/helpers/runtime.ts";
import { newId } from "../../shared/ids.ts";
import { restoreInstallationBackup } from "../domain/backup.ts";
import { savePerson } from "../domain/people.ts";
import { migrateTo, migrateToLatest } from "./connect.ts";
import type { GoogleLinkTable, ReviewItemTable } from "./schema.ts";

const captured = JSON.parse(readFileSync("test/fixtures/google/main-90d51f5.json", "utf8")) as {
	live: GoogleLinkTable;
	saved: GoogleLinkTable;
	dormant: GoogleLinkTable;
	staged: unknown;
	legacy: unknown;
	masked: ReviewItemTable;
	ordinary: ReviewItemTable;
};
const live = JSON.parse(captured.live.baseline_json);
const at = captured.live.last_synced_at;
const migration = "0015_google_erasure_legacy";
function stopped(row: GoogleLinkTable) {
	const { linkId, sharedReservation } = JSON.parse(row.baseline_json);
	return {
		...row,
		baseline_json: JSON.stringify({ linkId, reset: true, contributors: [], sharedReservation }),
		deleted_in_google: 1,
		last_error: "",
	};
}

it("stops each protected 0011 link and saved copy independently and preserves other bytes", async ({
	onTestFinished,
}) => {
	const runtime = await createTestRuntime();
	onTestFinished(() => runtime.dispose());
	const { db } = runtime.ctx;
	await migrateTo(runtime.database, "0014_reading_compare");
	const edit = person({ latin: "Wren" });
	await savePerson(runtime.ctx, null, { edit, baseUpdatedAt: null }, "owner");
	const seed = await db.selectFrom("person").selectAll().executeTakeFirstOrThrow();
	const { notes, values, salt, check } = live.erased;
	const { redacted } = live.biographies;
	const cases: Record<string, string> = {
		live: captured.live.baseline_json,
		saved: captured.saved.baseline_json,
		values: JSON.stringify({ erased: { values, notes: [], salt, check } }),
		notes: JSON.stringify({ erased: { values: {}, notes, salt } }),
		secondary: JSON.stringify({ erased: { values: {}, notes: [], salt, secondary: live.erased } }),
		budgetValues: JSON.stringify({ erased: { values: null, notes: [], salt } }),
		budgetNotes: JSON.stringify({ erased: { notes: null, values: {}, salt } }),
		nullIndex: '{"erased":null}',
		field: JSON.stringify({ phoneNumbers: live.phoneNumbers }),
		legacy: JSON.stringify({ phoneNumbers: captured.legacy }),
		hidden: JSON.stringify({ biographies: { redacted } }),
		hiddenField: JSON.stringify({ biographies: { hiddenNote: redacted[0] } }),
		hiddenNote: JSON.stringify({ hiddenNote: redacted[0] }),
		staged: JSON.stringify({ mergedSend: captured.staged, sharedReservation: "people/cSaved" }),
	};
	const unchanged: Record<string, string> = {
		dormant: captured.dormant.baseline_json,
		returned: ' { "phoneNumbers": {"returned":[0],"removals":{"1":{"contactId":"kept"}}} } ',
		reset: ' { "reset":true, "contributors":[] } ',
		already: JSON.stringify({ reset: true, contributors: [], erased: live.erased }),
		ordinary: JSON.stringify({
			erased: { salt, check, values: {}, notes: [] },
			biographies: { google: [{ value: "redacted" }] },
		}),
		malformed: "{unreadable",
	};
	// Cross a whole page, with a protected row on both sides of the boundary.
	const entries = Object.entries({ ...cases, ...unchanged });
	while (entries.length < 101) entries.push(["live", captured.live.baseline_json]);
	const rows = entries.map(([name, baseline_json], i) => ({
		...captured.live,
		person_id: newId(),
		resource_name: `people/c${i}`,
		baseline_json,
		last_error: name,
		deleted_in_google: name === "reset" || name === "already" ? (1 as const) : (0 as const),
	}));
	for (const row of rows) {
		await db
			.insertInto("person")
			.values({ ...seed, id: row.person_id })
			.execute();
		await db.insertInto("google_link").values(row).execute();
		await db
			.insertInto("change_log")
			.values({
				id: row.person_id,
				group_id: newId(),
				entity_type: "merge",
				entity_id: row.person_id,
				action: "merge",
				before_json: null,
				after_json: JSON.stringify({ version: 1, googleLinkBeforeMerge: row }, null, 1),
				actor: "owner",
				created_at: at,
			})
			.execute();
	}
	expect(await migrateToLatest(runtime.database)).toEqual([migration]);
	const links = await db.selectFrom("google_link").selectAll().orderBy("person_id").execute();
	const copies = await db
		.selectFrom("change_log")
		.select("after_json")
		.where("entity_type", "=", "merge")
		.orderBy("id")
		.execute();
	for (const [i, row] of rows.entries()) {
		const applies = row.last_error in cases;
		const expected = applies ? stopped(row) : row;
		expect(links[i], row.last_error).toEqual(expected);
		expect(copies[i]?.after_json, row.last_error).toBe(
			JSON.stringify(
				{ version: 1, googleLinkBeforeMerge: expected },
				null,
				applies ? undefined : 1,
			),
		);
	}
});

it("dismisses only open contact, masked or erased-origin questions, including copy owners", async ({
	onTestFinished,
}) => {
	const runtime = await createTestRuntime();
	onTestFinished(() => runtime.dispose());
	const { db } = runtime.ctx;
	await migrateTo(runtime.database, "0014_reading_compare");
	const add = async (latin: string) =>
		(
			await savePerson(
				runtime.ctx,
				null,
				{
					edit: person(
						{ latin },
						{
							identities: [identity({ latin: "Wren Works" }, [{ latin: "Artist" }])],
							contacts: [contact("mobile", "+12025550171")],
						},
					),
					baseUpdatedAt: null,
				},
				"owner",
			)
		).id;
	const a = await add("Fir"),
		b = await add("Ash"),
		c = await add("Pine");
	await db
		.insertInto("google_link")
		.values({ ...captured.live, person_id: a })
		.execute();
	await db
		.insertInto("change_log")
		.values({
			id: newId(),
			group_id: newId(),
			entity_type: "merge",
			entity_id: b,
			action: "merge",
			before_json: null,
			after_json: JSON.stringify({ googleLinkBeforeMerge: { ...captured.saved, person_id: b } }),
			actor: "owner",
			created_at: at,
		})
		.execute();
	const { id: roleId } = await db.selectFrom("identity").select("id").executeTakeFirstOrThrow();
	const { id: title } = await db
		.selectFrom("identity_title")
		.select("id")
		.executeTakeFirstOrThrow();
	const { id: phone } = await db.selectFrom("contact_point").select("id").executeTakeFirstOrThrow();
	const { ordinary, masked } = captured;
	const rows: ReviewItemTable[] = [];
	function question(
		name: string,
		payload: unknown,
		person_id = c,
		kind: ReviewItemTable["kind"] = "google_update",
	) {
		rows.push({
			...ordinary,
			id: newId(),
			subject_key: name,
			kind,
			person_id,
			payload_json: JSON.stringify(payload),
		});
	}
	for (const kind of ["google_deleted", "google_conflict", "google_update"] as const)
		question(kind, {}, a, kind);
	question("copy", {}, b);
	question("masked", { ...JSON.parse(masked.payload_json), agreements: {} });
	question("nested", { received: { before: { notes: { entries: [{ value: "…" }] } } } });
	question("destination", { take: { destinations: [{ value: "…", role: null }] } });
	question("extra", { google: { notes: "…" } }, c, "google_merged");
	question("mine", { mine: { notes: "…" } });
	question("revision", { agreements: JSON.parse(masked.payload_json).agreements });
	question("contact", { agreements: { [newId()]: {} } });
	question("role", { agreements: { organization: { roleId: newId() } } });
	question("title", { agreements: { organization: { titleIds: [newId()] } } });
	question("summary", { agreements: { notes: { summaryIds: [[roleId, newId()]] } } });
	question("job", { localJob: { roleId: newId() } });
	question("target", { destinationRoleId: newId() });
	const exemplar = await db.selectFrom("contact_point").selectAll().executeTakeFirstOrThrow();
	const points = Array.from({ length: 250 }, () => ({ ...exemplar, id: newId() }));
	for (let i = 0; i < points.length; i += 50)
		await db
			.insertInto("contact_point")
			.values(points.slice(i, i + 50))
			.execute();
	const origins = Object.fromEntries(points.map((point) => [point.id, {}]));
	question("missing on second page", { agreements: { ...origins, [newId()]: {} } });
	const previous = rows.length;
	question("all live", { agreements: origins });
	question("too deep", { google: { a: { b: { c: { d: { e: { f: "…" } } } } } } });
	rows.push(
		{ ...ordinary, person_id: c },
		{ ...masked, person_id: a, status: "resolved", resolved_at: at, resolution_json: "{}" },
	);
	question("independent", {}, a, "google_merged");
	question("other kind", { google: { notes: "…" } }, a, "tag_suggestion");
	question("kept", {
		agreements: {
			[phone]: {},
			organization: { roleId, titleIds: [title] },
			notes: { summaryIds: [[roleId, title]] },
		},
		google: { notes: "Wait…", labels: ["…"] },
	});
	for (const row of rows) await db.insertInto("review_item").values(row).execute();
	await migrateToLatest(runtime.database);
	for (const [i, row] of rows.entries()) {
		const actual = await db
			.selectFrom("review_item")
			.selectAll()
			.where("id", "=", row.id)
			.executeTakeFirstOrThrow();
		expect(actual, row.subject_key).toEqual(
			i < previous
				? {
						...row,
						status: "dismissed",
						resolved_at: expect.any(String),
						resolution_json: '{"reason":"reset"}',
					}
				: row,
		);
	}
});

it("upgrades main's 0011 installation ZIP through the backup staging database", async ({
	onTestFinished,
}) => {
	const runtime = await createTestRuntime();
	onTestFinished(() => runtime.dispose());
	const { ctx } = runtime;
	await restoreInstallationBackup(ctx, "test/fixtures/backups/google-0011.zip");
	expect(await ctx.db.selectFrom("google_link").selectAll().execute()).toEqual([
		stopped(captured.live),
	]);
	expect(await ctx.db.selectFrom("review_item").selectAll().execute()).toEqual([
		{
			...captured.masked,
			status: "dismissed",
			resolved_at: expect.any(String),
			resolution_json: '{"reason":"reset"}',
		},
	]);
});

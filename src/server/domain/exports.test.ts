import { setImmediate as nextTurn } from "node:timers/promises";
import sharp from "sharp";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { embedding, insertFace, insertPhoto } from "../../../test/helpers/faces.ts";
import { renderTestCard } from "../../../test/helpers/images.ts";
import { contact, ouyang, PRIVATE, person, wangDaming } from "../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { readsTable } from "../../../test/helpers/staging.ts";
import {
	exportQuerySchema,
	googleCsvQuerySchema,
	vCardExportQuerySchema,
} from "../../shared/api.ts";
import type { PersonEdit } from "../../shared/edit.ts";
import { AppError } from "../../shared/errors.ts";
import { addDays, newId } from "../../shared/ids.ts";
import { hashToken } from "../auth/sessions.ts";
import type { AppContext } from "../context.ts";
import { toCsv, toGoogleCsv } from "../export/csv.ts";
import { parseJsonExport, toJsonExport } from "../export/json.ts";
import { parseVCards } from "../export/vcard.ts";
import { parseImportFile } from "../import/index.ts";
import { appVersion } from "../version.ts";
import {
	calendarFeed,
	createCalendarFeed,
	exportContacts,
	hasCalendarFeed,
	revokeCalendarFeed,
} from "./exports.ts";
import { storePersonPhoto } from "./faces.ts";
import { archivePerson } from "./lifecycle.ts";
import { mergePeople } from "./merge.ts";
import { savePerson } from "./people.ts";
import { applyPersonEdit } from "./person-edit.ts";
import { writeSetting } from "./settings.ts";

let runtime: TestRuntime;
let ctx: AppContext;
const at = "2026-12-31T18:15:00.000Z";
const meta = { exportedAt: at, appVersion: appVersion() };

beforeEach(async () => {
	runtime = await createTestRuntime(
		{ MYNETWORK_TIME_ZONE: "Asia/Taipei" },
		{ now: () => new Date(at) },
	);
	ctx = runtime.ctx;
});
afterEach(async () => runtime.dispose());

const add = (edit: PersonEdit) => savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
async function output(request: Parameters<typeof exportContacts>[1]) {
	let text = "";
	for await (const part of exportContacts(ctx, request)) text += part;
	return text;
}

it("exports the filtered list across pages, or the selected ids once in order, excluding merged rows", async () => {
	const a = await add(wangDaming());
	const b = await add(ouyang());
	const me = await add(person({ latin: "Self" }, { isSelf: true }));
	const archived = await add(person({ latin: "Archived" }));
	const merged = await add(person({ latin: "Merged" }));
	await archivePerson(ctx, archived.id, "owner");
	await mergePeople(ctx, a.id, merged.id, "owner");

	const selected = async (params: Record<string, string> = {}) => {
		const json = await output({ format: "json", query: exportQuerySchema.parse(params) });
		const result = parseJsonExport(json);
		expect(result).toMatchObject(meta);
		return result.people.map((p) => p.id);
	};
	expect((await selected({ limit: "1", cursor: "1" })).sort()).toEqual([a.id, b.id].sort());
	expect(await selected({ q: "david", orgKinds: "association" })).toEqual([a.id]);
	expect(await selected({ q: "nowhere" })).toEqual([]);
	expect(await selected({ status: "archived" })).toEqual([archived.id]);
	expect(await selected({ self: "only" })).toEqual([me.id]);
	expect(
		await selected({ ids: [b.id, merged.id, a.id, a.id, archived.id, me.id].join(",") }),
	).toEqual([b.id, a.id]);
	expect(await selected({ ids: me.id, self: "include" })).toEqual([me.id]);
});

it("releases the batch connection while the consumer pauses and reads the next batch afresh", async () => {
	const first = await add(wangDaming());
	const last = await add(ouyang());
	const ids = [first.id, ...Array.from({ length: 499 }, () => newId()), last.id];
	const query = exportQuerySchema.parse({ ids });
	// Pin even the Postgres pool to one connection so a writer cannot borrow another.
	await ctx.db.connection().execute(async (db) => {
		const pinned = { ...ctx, db };
		const tally = { people: 0 };
		const stream = exportContacts(pinned, { format: "json", query }, tally);
		let text = "";
		for await (const part of stream) {
			text += part;
			if (part.includes(first.id)) await archivePerson(pinned, last.id, "owner");
		}
		expect(parseJsonExport(text).people).toEqual([first]);
		expect(tally.people).toBe(1);
	});
});

it("writes a valid empty selection and header-only downloads", async () => {
	const archived = await add(wangDaming());
	await archivePerson(ctx, archived.id, "owner");
	const selection = exportQuerySchema.parse({ ids: [archived.id] });
	expect(await output({ format: "json", query: selection })).toBe(toJsonExport([], meta));
	const query = exportQuerySchema.parse({});
	expect(await output({ format: "csv", query })).toBe(toCsv([]));
	expect(await output({ format: "google", query })).toBe(toGoogleCsv([], { prefer: "local" }));
});

it("honours a vCard script choice and defaults to the language for an unset preference", async () => {
	await add(ouyang());
	await writeSetting(ctx.db, at, "preferences", {
		showLocalNumbers: true,
		language: "en",
		defaultRegion: "TW",
	});
	const name = async (prefer?: string) => {
		const query = vCardExportQuerySchema.parse({ prefer });
		return parseVCards(await output({ format: "vcf", query }))[0]?.formattedName;
	};
	expect(await name("local")).toBe(`${PRIVATE.nameLocal} ${PRIVATE.nameLatin}`);
	expect(await name()).toBe(`${PRIVATE.nameLatin} ${PRIVATE.nameLocal}`);
});

it("reports a portrait storage outage instead of silently omitting the photo", async () => {
	const { id } = await add(wangDaming());
	await insertPhoto(ctx, { personId: id });
	using get = vi.spyOn(ctx.blobs, "get");
	get.mockRejectedValueOnce(new AppError("busy", "Storage unavailable"));
	const query = vCardExportQuerySchema.parse({ photos: "1" });
	await expect(output({ format: "vcf", query })).rejects.toMatchObject({ code: "busy" });
});

it("round trips bilingual text through the native formats and leaves Google addresses verbatim", async () => {
	const saved = await add(ouyang());
	await writeSetting(ctx.db, at, "preferences", {
		showLocalNumbers: true,
		language: "en",
		defaultRegion: "TW",
	});
	const query = exportQuerySchema.parse({});
	const csv = await output({ format: "csv", query });
	expect(csv).toMatch(/^\uFEFFperson_id,name_local,/);
	expect(parseImportFile(Buffer.from(csv))).toMatchObject({
		format: "my-network-csv",
		contacts: [
			{
				draft: { person: { name: saved.name } },
				note: PRIVATE.note,
				nextFollowupNote: PRIVATE.followupNote,
			},
		],
	});
	const google = await output({
		format: "google",
		query: googleCsvQuerySchema.parse({ prefer: "local" }),
	});
	expect(google).toMatch(/^\uFEFFFirst Name,/);
	expect(google).toContain(PRIVATE.address);
	expect(google).toContain(`${PRIVATE.nameLocal} ${PRIVATE.nameLatin}`);
	expect(google).toContain("Follow-up note");
	expect(parseImportFile(Buffer.from(google)).format).toBe("google-csv");
	expect(parseJsonExport(await output({ format: "json", query }))).toEqual({
		...meta,
		people: [saved],
	});
	const vcf = await output({ format: "vcf", query: vCardExportQuerySchema.parse({}) });
	expect(parseVCards(vcf)).toMatchObject([
		{
			version: "3.0",
			formattedName: `${PRIVATE.nameLatin} ${PRIVATE.nameLocal}`,
			note: expect.stringContaining("Follow-up note"),
		},
	]);
});

it("preserves a single envelope and the widest Google columns across a 500-person boundary", async () => {
	const first = await add(wangDaming());
	const ids = [first.id];
	await ctx.db.transaction().execute(async (tx) => {
		for (let i = 0; i < 499; i++) {
			const saved = await applyPersonEdit(tx, at, null, person({ latin: `Contact ${i}` }), {
				actor: "owner",
				action: "create",
				defaultRegion: "TW",
			});
			ids.push(saved.personId);
		}
	});
	const last = await add(
		person(
			{ latin: "Last" },
			{
				note: 'two\r\n"lines"',
				contacts: [contact("email", "a@test.example"), contact("email", "b@test.example")],
			},
		),
	);
	const query = exportQuerySchema.parse({ ids: [...ids, last.id] });
	const json = await output({ format: "json", query });
	const { people } = parseJsonExport(json);
	expect(people).toHaveLength(501);
	expect(people[0]?.id).toBe(first.id);
	expect(people.at(-1)?.id).toBe(last.id);
	expect(json === toJsonExport(people, meta)).toBe(true);
	expect((await output({ format: "csv", query })) === toCsv(people)).toBe(true);
	expect(
		(await output({ format: "google", query })) === toGoogleCsv(people, { prefer: "local" }),
	).toBe(true);

	// The header has gone out. A concurrent edit now needs a third email column.
	const stream = exportContacts(ctx, { format: "google", query });
	expect((await stream.next()).value).toContain("E-mail 2 - Label");
	await savePerson(
		ctx,
		last.id,
		{
			baseUpdatedAt: last.updatedAt,
			edit: person(
				{ latin: "Last" },
				{
					contacts: ["a", "b", "c"].map((name) => contact("email", `${name}@test.example`)),
				},
			),
		},
		"owner",
	);
	await stream.next();
	await expect(stream.next()).rejects.toMatchObject({ code: "conflict" });
}, 120_000);

it("embeds only requested portraits, preferring the face crop to a newer full photo", async () => {
	const { id } = await add(wangDaming());
	const get = async (photos: string) =>
		parseVCards(await output({ format: "vcf", query: vCardExportQuerySchema.parse({ photos }) }))[0]
			?.photos;
	const metadata = async () => {
		const photo = (await get("1"))?.[0];
		if (!(photo instanceof Uint8Array)) throw new Error("Expected embedded JPEG");
		return sharp(photo).metadata();
	};
	expect(await get("1")).toEqual([]);
	const full = { personId: id, cardId: null, bytes: await renderTestCard() };
	await storePersonPhoto(ctx, full);
	expect(await get("0")).toEqual([]);
	expect(await metadata()).toMatchObject({ format: "jpeg", width: 512 });
	const photoId = await insertPhoto(ctx, { personId: id, shade: 30 });
	await insertFace(ctx, embedding({ 0: 1 }), { personId: id, photoId });
	await storePersonPhoto(ctx, full);
	expect(await metadata()).toMatchObject({ format: "jpeg", width: 64, height: 64 });
});

it("stores only a hash and makes replacement and revocation effective immediately", async () => {
	const origin = "https://calendar.example";
	expect(await hasCalendarFeed(ctx)).toBe(false);
	const url = await createCalendarFeed(ctx, origin);
	expect(url).toMatch(/^https:\/\/calendar\.example\/api\/calendar\/[a-zA-Z0-9_-]{43}\.ics$/);
	const token = url.slice(-47, -4);
	expect(await hasCalendarFeed(ctx)).toBe(true);
	const secrets = await ctx.db.selectFrom("auth_secret").select("value_json").execute();
	expect(secrets).toContainEqual({ value_json: JSON.stringify(hashToken(token)) });
	expect(JSON.stringify(secrets)).not.toContain(token);
	expect(await calendarFeed(ctx, token)).toContain("BEGIN:VCALENDAR");
	const next = (await createCalendarFeed(ctx, origin)).slice(-47, -4);
	await expect(calendarFeed(ctx, token)).rejects.toMatchObject({ code: "not_found" });
	expect(await calendarFeed(ctx, next)).toContain("END:VCALENDAR");
	await revokeCalendarFeed(ctx);
	expect(await hasCalendarFeed(ctx)).toBe(false);
	await expect(calendarFeed(ctx, next)).rejects.toMatchObject({ code: "not_found" });
});

it("includes both local-date boundaries, only for active contacts, without inventing an app URL", async () => {
	const today = "2027-01-01";
	const due = async (latin: string, days: number, isSelf = false) =>
		add(
			person(
				{ latin },
				{ isSelf, nextFollowupDate: addDays(today, days), nextFollowupNote: `Call ${latin}` },
			),
		);
	await due("Yesterday", -31);
	await due("Start", -30);
	await due("End", 365);
	await due("Later", 366);
	await due("Self", 0, true);
	await add(person({ latin: "Undated" }));
	await archivePerson(ctx, (await due("Archived", 0)).id, "owner");
	const kept = await due("Today", 0);
	await mergePeople(ctx, kept.id, (await due("Merged", 0)).id, "owner");
	const url = await createCalendarFeed(ctx, "http://localhost");
	const ics = await calendarFeed(ctx, url.slice(-47, -4));
	expect(ics.match(/^SUMMARY:.+$/gm)).toEqual([
		"SUMMARY:聯絡: Start",
		"SUMMARY:聯絡: Today",
		"SUMMARY:聯絡: End",
	]);
	expect(ics).toContain("DESCRIPTION:Call Start");
	expect(ics).toContain("DTSTART;VALUE=DATE:20270101");
	expect(ics).not.toContain("URL:");
});

it("uses the English calendar name, reminder and name order", async () => {
	await writeSetting(ctx.db, at, "preferences", {
		showLocalNumbers: true,
		language: "en",
		defaultRegion: "TW",
	});
	await add(person({ local: "王大明", latin: "David Wang" }, { nextFollowupDate: "2027-01-01" }));
	const url = await createCalendarFeed(ctx, "https://calendar.example");
	const ics = await calendarFeed(ctx, url.slice(-47, -4));
	expect(ics).toContain("X-WR-CALNAME:My Network");
	expect(ics).toContain("SUMMARY:Follow up: David Wang 王大明");
});

it("gives scheduled work a turn between batches in both Google passes with a fast consumer", async () => {
	const first = await add(wangDaming());
	const last = await add(ouyang());
	const ids = [first.id, ...Array.from({ length: 499 }, () => newId()), last.id];
	const query = googleCsvQuerySchema.parse({ ids });
	const events: string[] = [];
	const turns: Promise<void>[] = [];
	const db = ctx.db.withPlugin({
		transformQuery({ node }) {
			if (readsTable("identity")(node)) {
				const batch = turns.length;
				events.push(`read ${batch}`);
				turns.push(
					nextTurn().then(() => {
						events.push(`turn ${batch}`);
					}),
				);
			}
			return node;
		},
		async transformResult({ result }) {
			return result;
		},
	});
	const tally = { people: 0 };
	let text = "";
	for await (const part of exportContacts({ ...ctx, db }, { format: "google", query }, tally))
		text += part;
	await Promise.all(turns);
	expect(tally.people).toBe(2);
	expect(text).toBe(toGoogleCsv([first, last], { prefer: "local" }));
	expect(turns).toHaveLength(4);
	expect(events.indexOf("turn 0")).toBeLessThan(events.indexOf("read 1"));
	expect(events.indexOf("turn 2")).toBeLessThan(events.indexOf("read 3"));
});

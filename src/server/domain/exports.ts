import { randomBytes, timingSafeEqual } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import type {
	ExportQuery,
	GoogleCsvQuery,
	IdentityVCardQuery,
	PersonVCardQuery,
	VCardExportQuery,
} from "../../shared/api.ts";
import { AppError } from "../../shared/errors.ts";
import { addDays, localDate } from "../../shared/ids.ts";
import type { Identity, PersonDetail } from "../../shared/model.ts";
import type { PersonStatus } from "../../shared/vocab.ts";
import { hashToken } from "../auth/sessions.ts";
import type { AppContext } from "../context.ts";
import { chunk, inChunks, readTransaction } from "../db/util.ts";
import { toCsv, toGoogleCsv } from "../export/csv.ts";
import { toIcsCalendar } from "../export/ics.ts";
import { toJsonExport } from "../export/json.ts";
import type { ExportLanguage } from "../export/labels.ts";
import { identityVCard, isActiveContact, sideBySide, toVCards } from "../export/vcard.ts";
import { normalizePhoto } from "../imaging/normalize.ts";
import { appVersion } from "../version.ts";
import { filterFromQuery, findPeopleIds, readPersonSnapshot } from "./people.ts";
import { loadPersonDetails } from "./people-read.ts";
import { readSetting } from "./settings.ts";

const productId = () => `-//My Network//${appVersion()}//EN`;

export function exportLabelsFor(language: ExportLanguage) {
	const prefer = language === "en" ? "latin" : "local";
	return { language, prefer, productId: productId() } as const;
}

export async function portraitJpeg(ctx: AppContext, sha: string, size: number) {
	return (await normalizePhoto(await ctx.blobs.get(sha), size)).bytes;
}

// The public address-book card treats every personal detail as private. Only
// contacts on the selected role can appear, and retired ones never do.
function publicRole(role: Identity): Identity {
	return {
		...role,
		contacts: role.contacts.filter(isActiveContact),
		titles: role.titles.filter((title) => title.isCurrent),
		note: "",
		startDate: null,
		endDate: null,
	};
}

// The 4.0 writer always includes the complete record. Give it only shareable
// fields and remove its record identifiers (including folded continuations).
function publicRecord(person: PersonDetail, identityId?: string): PersonDetail {
	return {
		...person,
		nickname: "",
		note: "",
		nextFollowupDate: null,
		nextFollowupNote: "",
		lastContactedDate: null,
		tags: [],
		cards: [],
		contacts: [],
		identities: person.identities
			.filter((role) => (identityId === undefined ? role.isCurrent : role.id === identityId))
			.map(publicRole),
	};
}

async function vCard(
	ctx: AppContext,
	person: PersonDetail,
	language: ExportLanguage,
	query: PersonVCardQuery | IdentityVCardQuery,
	identityId?: string,
) {
	const defaults = exportLabelsFor(language);
	const options = {
		...defaults,
		version: query.version,
		audience: query.audience,
		includeMetadata: query.audience !== "public",
		layout: "layout" in query ? query.layout : ("person" as const),
		extension: "extension" in query ? query.extension : ("label" as const),
		prefer: "prefer" in query ? (query.prefer ?? defaults.prefer) : defaults.prefer,
		photos: new Map<string, Uint8Array>(),
	};
	if ("photos" in query && query.photos === "1") {
		const sha = person.avatarSha ?? person.photos[0]?.originalSha;
		if (sha) {
			try {
				options.photos.set(person.id, await portraitJpeg(ctx, sha, 512));
			} catch (error) {
				// A missing or unreadable portrait should not interrupt the download.
				if (
					!(error instanceof AppError) ||
					(error.code !== "not_found" && error.code !== "unsupported_media")
				)
					throw error;
			}
		}
	}
	const publicV4 = query.version === "4.0" && query.audience === "public";
	const record = publicV4 ? publicRecord(person, identityId) : person;
	const text =
		identityId === undefined
			? toVCards([record], options)
			: identityVCard(record, identityId, options);
	return publicV4
		? text.replace(
				/^(?:PRODID|UID|REV|item\d+\.X-IDENTITY)(?:;[^:\r\n]*)?:.*(?:\r\n .*)*\r\n/gm,
				"",
			)
		: text;
}

export async function exportPersonVCard(
	ctx: AppContext,
	id: string,
	query: PersonVCardQuery | IdentityVCardQuery,
	identityId?: string,
) {
	const person = await readPersonSnapshot(ctx.db, id);
	const { language } = await readSetting(ctx.db, "preferences");
	return vCard(ctx, person, language, query, identityId);
}

type ContactExport =
	| { format: "vcf"; query: VCardExportQuery }
	| { format: "csv" | "json"; query: ExportQuery }
	| { format: "google"; query: GoogleCsvQuery };

const BATCH = 500;

function matchesSelection(query: ExportQuery, status: PersonStatus, isSelf: boolean) {
	return (
		status === query.status && (query.self === "include" || isSelf === (query.self === "only"))
	);
}

/** Count distinct matches for the download headers without loading details or following merges. */
export async function countSelectedContacts(ctx: AppContext, query: ExportQuery) {
	const rows = await inChunks(query.ids ?? [], (part) =>
		ctx.db.selectFrom("person").select(["status", "is_self"]).where("id", "in", part).execute(),
	);
	return rows.filter((row) => matchesSelection(query, row.status, row.is_self === 1)).length;
}

async function* batches(ctx: AppContext, query: ExportQuery, ids: string[]) {
	for (const part of chunk(ids, BATCH)) {
		// Synchronous SQLite can otherwise run a whole pass as microtasks.
		// Give incoming requests a turn before every snapshot, also between two passes.
		await setImmediate();
		// This is getPerson's batch reader. Resolving merged ids individually
		// would silently substitute other people for a saved selection.
		// Finish the snapshot before yielding to the encoder, portrait store or stream.
		const people = await readTransaction(ctx.db, (tx) => loadPersonDetails(tx, part));
		yield people.filter((person) => matchesSelection(query, person.status, person.isSelf));
	}
}

const csvHeader = (csv: string) => csv.slice(0, csv.indexOf("\r\n") + 2);

// Google numbers its columns up to the widest row in each group. For a
// multi-batch file, retain just those rows to give every batch the same header.
async function googleColumns(
	ctx: AppContext,
	query: ExportQuery,
	ids: string[],
	encode: (people: PersonDetail[]) => string,
) {
	const widest = new Map<string, { count: number; person: PersonDetail }>();
	if (ids.length > BATCH) {
		for await (const people of batches(ctx, query, ids)) {
			for (const person of people) {
				for (const [, group, index] of csvHeader(encode([person])).matchAll(
					/,([^,]+) (\d+) - Label/g,
				)) {
					if (group && Number(index) > (widest.get(group)?.count ?? 1)) {
						widest.set(group, { count: Number(index), person });
					}
				}
			}
		}
	}
	return [...new Set([...widest.values()].map(({ person }) => person))];
}

/** `tally.people` counts the people written, for callers that report a partial selection. */
export async function* exportContacts(
	ctx: AppContext,
	request: ContactExport,
	tally?: { people: number },
) {
	const { query } = request;
	const ids =
		query.ids === undefined
			? await findPeopleIds(ctx, filterFromQuery(query), query.sort)
			: [...new Set(query.ids)];
	const { language } = await readSetting(ctx.db, "preferences");
	async function* written() {
		for await (const people of batches(ctx, query, ids)) {
			if (tally) tally.people += people.length;
			yield people;
		}
	}
	if (request.format === "vcf") {
		for await (const people of written()) {
			// Release the JPEG and folded PHOTO before decoding the next portrait.
			for (const person of people) yield await vCard(ctx, person, language, request.query);
		}
		return;
	}
	if (request.format === "json") {
		const meta = { exportedAt: ctx.now().toISOString(), appVersion: appVersion() };
		const envelope = toJsonExport([], meta);
		const start = envelope.indexOf("[") + 1;
		let first = true;
		yield envelope.slice(0, start);
		for await (const people of written()) {
			if (!people.length) continue;
			const json = toJsonExport(people, meta);
			yield (first ? "" : ",") + json.slice(start, json.lastIndexOf("]")).trimEnd();
			first = false;
		}
		yield (first ? "" : "\n  ") + envelope.slice(start);
		return;
	}
	const prefer =
		request.format === "google"
			? (request.query.prefer ?? exportLabelsFor(language).prefer)
			: "local";
	const encode = (people: PersonDetail[]) =>
		request.format === "google" ? toGoogleCsv(people, { prefer, language }) : toCsv(people);
	const samples = request.format === "google" ? await googleColumns(ctx, query, ids, encode) : [];
	const prefix = encode(samples);
	let first = true;
	for await (const people of written()) {
		const csv = encode([...samples, ...people]);
		const header = csvHeader(csv);
		if (ids.length > BATCH && header !== csvHeader(prefix)) {
			throw new AppError("conflict", "Contact columns changed during export");
		}
		if (first) yield header;
		yield csv.slice(samples.length ? prefix.length : header.length);
		first = false;
	}
	if (first) yield csvHeader(prefix);
}

// The calendar feed is separate from the login secrets. Keep the
// same JSON representation and single-row upsert for the feed's separate key.
const FEED_KEY = "calendar_feed";

async function feedHash(ctx: AppContext) {
	const row = await ctx.db
		.selectFrom("auth_secret")
		.select("value_json")
		.where("key", "=", FEED_KEY)
		.executeTakeFirst();
	return row?.value_json.match(/^"([a-f0-9]{64})"$/)?.[1];
}

export async function hasCalendarFeed(ctx: AppContext) {
	return (await feedHash(ctx)) !== undefined;
}

export async function createCalendarFeed(ctx: AppContext, origin: string) {
	const token = randomBytes(32).toString("base64url");
	const url = new URL(`/api/calendar/${token}.ics`, ctx.config.publicUrl ?? origin);
	const values = {
		value_json: JSON.stringify(hashToken(token)),
		updated_at: ctx.now().toISOString(),
	};
	await ctx.db
		.insertInto("auth_secret")
		.values({ key: FEED_KEY, ...values })
		.onConflict((conflict) => conflict.column("key").doUpdateSet(values))
		.execute();
	return url.href;
}

export async function revokeCalendarFeed(ctx: AppContext) {
	await ctx.db.deleteFrom("auth_secret").where("key", "=", FEED_KEY).execute();
}

export async function calendarFeed(ctx: AppContext, token: string) {
	const hash = await feedHash(ctx);
	if (!hash || !timingSafeEqual(Buffer.from(hash, "hex"), Buffer.from(hashToken(token), "hex"))) {
		throw new AppError("not_found", "No such API route");
	}
	const now = ctx.now();
	const today = localDate(ctx.config.timeZone, now);
	const { language } = await readSetting(ctx.db, "preferences");
	const options = exportLabelsFor(language);
	const people = await ctx.db
		.selectFrom("person")
		.select(["id", "name_local", "name_latin", "next_followup_date", "next_followup_note"])
		.where("status", "=", "active")
		.where("is_self", "=", 0)
		.where("next_followup_date", ">=", addDays(today, -30))
		.where("next_followup_date", "<=", addDays(today, 365))
		.orderBy("next_followup_date")
		.orderBy("id")
		.execute();
	const items = people.flatMap((person) =>
		person.next_followup_date === null
			? []
			: [
					{
						personId: person.id,
						name: sideBySide(
							{ local: person.name_local, latin: person.name_latin },
							options.prefer,
						),
						date: person.next_followup_date,
						note: person.next_followup_note,
						url: ctx.config.publicUrl
							? new URL(`/people/${person.id}`, ctx.config.publicUrl).href
							: null,
					},
				],
	);
	return toIcsCalendar(items, {
		...options,
		now,
		calendarName: language === "en" ? "My Network" : "我的人脈",
	});
}

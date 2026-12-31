import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { sql } from "kysely";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { signedInApp } from "../../../test/helpers/http.ts";
import { renderTestCard } from "../../../test/helpers/images.ts";
import { identity, person } from "../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { cardSvgQuerySchema } from "../../shared/api.ts";
import { bilingual } from "../../shared/bilingual.ts";
import { editFromDetail, type PersonEdit, personEditSchema } from "../../shared/edit.ts";
import { newId } from "../../shared/ids.ts";
import { personDetailSchema } from "../../shared/model.ts";
import { writeBackup } from "../backup/index.ts";
import { migrateTo, migrateToLatest } from "../db/connect.ts";
import { writeTransaction } from "../db/util.ts";
import { toGoogleCsv } from "../export/csv.ts";
import { parseJsonExport, toJsonExport } from "../export/json.ts";
import { identityVCard, toVCards } from "../export/vcard-writer.ts";
import { googleContact } from "../google/import-contact.ts";
import { ManagedGroups } from "../google/labels.ts";
import { googlePerson } from "../google/mapping.ts";
import { applyWallet, checkWalletRequest, walletStatus } from "../import/wallet/apply.ts";
import { previewWallet } from "../import/wallet/preview.ts";
import { contactDetail } from "../mcp/tools/views.ts";
import { renderDigitalCard } from "../print/digital-card.ts";
import { restoreInstallationBackup, writeInstallationBackup } from "./backup.ts";
import * as confirmations from "./confirm.ts";
import { exportLabelsFor } from "./exports.ts";
import { applyImport, previewImport, saveImportContact } from "./import.ts";
import { deletePerson } from "./lifecycle.ts";
import { mergePeople, undoMergePeople } from "./merge.ts";
import { projectedValues, sentContributions, transferred } from "./merge-values.ts";
import { getPerson, savePerson } from "./people.ts";
import { readSetting } from "./settings.ts";

let runtime: TestRuntime;
beforeEach(async () => {
	runtime = await createTestRuntime();
});
afterEach(async () => runtime.dispose());

const none = { familyName: bilingual(), givenName: bilingual() };
const both = { familyName: bilingual("歐陽", "Wang"), givenName: bilingual("娜娜", "Da-Ming") };
const latin = { familyName: bilingual("", "Wang"), givenName: bilingual("", "Da-Ming") };
const local = { familyName: bilingual("歐陽"), givenName: bilingual("娜娜") };
const full = bilingual("歐陽娜娜", "Wang Da-Ming");
async function readDetail(...args: Parameters<typeof getPerson>) {
	return personDetailSchema.parse(await getPerson(...args));
}
function create(edit: PersonEdit) {
	return savePerson(runtime.ctx, null, { edit, baseUpdatedAt: null }, "owner");
}
async function fromFile(text: string, target?: string) {
	const { ctx } = runtime;
	const bytes = Buffer.from(text);
	const { fileSha256 } = await previewImport(ctx, bytes);
	const report = await applyImport(
		ctx,
		bytes,
		{
			fileSha256,
			decisions: [
				target
					? { position: 1, action: "merge", personId: target }
					: { position: 1, action: "new" },
			],
		},
		"owner",
	);
	expect(report.failed).toEqual([]);
	return readDetail(ctx.db, (report.created[0] ?? report.merged[0])?.personId ?? "");
}
function card(lines: string) {
	return `BEGIN:VCARD\r\nVERSION:3.0\r\n${lines}\r\nEND:VCARD\r\n`;
}
it("stores only explicit vCard pairs, including middle names, preserving FN and excluding affixes", async () => {
	expect(await fromFile(card("FN:Wang Da-Ming\r\nN:Wang;Da-Ming;;;"))).toMatchObject({
		...latin,
		name: bilingual("", full.latin),
	});
	expect(await fromFile(card("N:歐陽;娜娜;;;\r\nN:Wang;Da-Ming;;;"))).toMatchObject(both);
	expect(await fromFile(card("N:Wang;Da-Ming;;;\r\nN:Other;Second;;;"))).toMatchObject(latin);
	expect(await fromFile(card("FN:Other Display\r\nN:Wang;Da;Ming;;"))).toMatchObject({
		name: bilingual("", "Other Display"),
		...latin,
		givenName: bilingual("", "Da Ming"),
	});
	for (const line of [
		"FN:Wang Da-Ming",
		"N:Wang;Da-Ming;;Dr.;",
		"N:Wang;Da-Ming;;;Jr.",
		"N:Wang;;Extra;;",
		"N:;Da-Ming;;;",
		"N:Wang;娜娜;;;",
	]) {
		expect(await fromFile(card(line)), line).toMatchObject(none);
	}
});
it("reads explicit generic, Outlook and Google CSV pairs without splitting display names", async () => {
	expect(await fromFile("姓,名,Last,First\n歐陽,娜娜,Wang,Da-Ming")).toMatchObject(both);
	expect(await fromFile("姓,名,Last,First,Prefix\n歐陽,娜娜,Wang,Da-Ming,Dr.")).toMatchObject(
		local,
	);
	expect(await fromFile("First Name,Last Name,Middle Name\nDa,Wang,Ming")).toMatchObject({
		...latin,
		givenName: bilingual("", "Da Ming"),
	});
	expect(await fromFile("First Name,Last Name,Business Phone\nDa-Ming,Wang,")).toMatchObject(latin);
	expect(await fromFile("Given Name,Family Name\nDa-Ming,Wang")).toMatchObject(latin);
	for (const csv of [
		"姓名,姓\n歐陽娜娜,歐陽",
		"Name,First Name\nWang Da-Ming,Da-Ming",
		"First,Last,Prefix\nDa-Ming,Wang,Dr.",
		"First,Last,Suffix\nDa-Ming,Wang,Jr.",
		"Given Name,Family Name,Name Suffix\nDa-Ming,Wang,Jr.",
		"Given Name,Family Name,Prefix\nDa-Ming,Wang,Dr.",
		"Given Name,Family Name,Suffix\nDa-Ming,Wang,Jr.",
		"First Name,Last Name,Business Phone,Title\nDa-Ming,Wang,,Dr.",
	]) {
		expect(await fromFile(csv), csv).toMatchObject(none);
	}
});
it("imports all four wallet fields alongside displayed names, skipping incomplete and prefixed pairs", async () => {
	const { ctx } = runtime;
	const file = join(runtime.dataDir, "wallet.json");
	const row = { lastName: "歐陽", firstName: "娜娜", surnameEn: "Wang", givenNameEn: "Da-Ming" };
	await writeFile(
		file,
		JSON.stringify([
			{ ...row, fn: full.local, nameEn: full.latin },
			{ ...row, prefix: "Dr." },
			{ fn: "Wang Da-Ming", surnameEn: "Wang" },
			{ fn: "歐陽娜娜" },
			{ ...row, originalImageBase64: (await renderTestCard()).toString("base64") },
			{ fn: "A", surnameEn: "S".repeat(500), givenNameEn: "A" },
			{ fn: "B", surnameEn: "S".repeat(501), givenNameEn: "B" },
			{ fn: "C", surnameEn: "S", givenNameEn: "C".repeat(501) },
			{ lastName: "歐陽", firstName: "娜娜", prefix: "Dr." },
			{ lastName: "歐陽", firstName: "娜娜", suffix: "Jr." },
		]),
	);
	const signal = new AbortController().signal;
	const source = await previewWallet(ctx, file, "wallet.json", {}, signal);
	try {
		const status = walletStatus(source.rows.length);
		await applyWallet(
			ctx,
			source,
			checkWalletRequest(source, {
				rest: "skip",
				decisions: source.rows.map(({ position }) => ({ position, action: "new" })),
			}),
			"owner",
			signal,
			status,
		);
		expect(status.counts).toMatchObject({
			contactsCreated: 7,
			cardsWithContact: 1,
			failed: 0,
			skipped: { blocked: 2 },
		});
		expect(source.rows[6]?.problems[0]?.field).toBe("person.familyName.latin");
		expect(source.rows[7]?.problems[0]?.field).toBe("person.givenName.latin");
		expect(source.rows[4]?.draft.person).not.toHaveProperty("familyName");
		const rows = await ctx.db.selectFrom("person").select("id").orderBy("id").execute();
		expect(await Promise.all(rows.map(({ id }) => readDetail(ctx.db, id)))).toMatchObject([
			both,
			local,
			none,
			none,
			both,
			{ familyName: bilingual("", "S".repeat(500)), givenName: bilingual("", "A") },
			none,
			none,
		]);
	} finally {
		source.close();
	}
});
it("protects edits between wallet picture confirmation and saving parts", async () => {
	const { ctx } = runtime;
	const file = join(runtime.dataDir, "changed.json");
	const originalImageBase64 = (await renderTestCard()).toString("base64");
	const rows = ["familyName", "givenName", "deleted"].map((action, i) => ({
		originalImageBase64,
		lastName: "歐陽",
		firstName: "娜娜",
		note: action,
		timestamp: i + 1,
	}));
	await writeFile(file, JSON.stringify(rows));
	const signal = new AbortController().signal;
	const source = await previewWallet(ctx, file, "changed.json", {}, signal);
	const confirm = confirmations.confirmCard;
	const ids: string[] = [];
	using spy = vi.spyOn(confirmations, "confirmCard").mockImplementation(async (...args) => {
		const result = await confirm(...args);
		const id = result.personId;
		ids.push(id);
		const saved = await readDetail(ctx.db, id);
		expect(saved).toMatchObject(none);
		const field = rows[ids.length - 1]?.note;
		if (field === "deleted") await deletePerson(ctx, id, { deleteCards: false }, "owner");
		else if (field)
			await savePerson(
				ctx,
				id,
				{
					edit: { ...editFromDetail(saved), [field]: bilingual("改") },
					baseUpdatedAt: saved.updatedAt,
				},
				"owner",
			);
		return result;
	});
	try {
		const status = walletStatus(rows.length);
		await applyWallet(
			ctx,
			source,
			checkWalletRequest(source, {
				rest: "skip",
				decisions: source.rows.map(({ position }) => ({ position, action: "new" })),
			}),
			"owner",
			signal,
			status,
		);
		expect(spy).toHaveBeenCalledTimes(3);
		expect(status.failed.map((f) => f.reason)).toEqual(["conflict", "conflict", "conflict"]);
		expect(status.failed[0]?.message).toContain("name parts");
		expect(await readDetail(ctx.db, ids[0] ?? "")).toMatchObject({
			...none,
			familyName: bilingual("改"),
		});
		expect(await readDetail(ctx.db, ids[1] ?? "")).toMatchObject({
			...none,
			givenName: bilingual("改"),
		});
	} finally {
		source.close();
	}
});
it("stores the parts of the Google name it shows, never synthesizing pairs from display or affixed values", async () => {
	const { ctx } = runtime;
	const name = { familyName: "Wang", givenName: "Da-Ming" };
	async function save(
		names: Record<string, string>[],
		target: string | null = null,
		missing: ("familyName" | "givenName")[] = [],
	) {
		const contact = googleContact(
			{ fields: { names }, source: {}, etag: "v1", resourceName: "people/1", updateTime: null },
			1,
			new ManagedGroups([]),
			"en",
		);
		expect(contact.draft.person).not.toHaveProperty("familyName");
		for (const field of missing) Reflect.deleteProperty(contact, field);
		const preferences = await readSetting(ctx.db, "preferences");
		const result = await writeTransaction(ctx.db, (tx) =>
			saveImportContact(tx, contact, target, "owner", preferences, ctx.now(), ctx.config.timeZone),
		);
		return readDetail(ctx.db, result.personId);
	}
	const other = { familyName: "歐陽", givenName: "娜娜" };
	// A second entry comes from another source; its parts would not match the stored name.
	expect(await save([name, other])).toMatchObject({
		...latin,
		name: bilingual("", "Da-Ming Wang"),
	});
	expect(await save([other, name])).toMatchObject({ ...local, name: bilingual("歐陽娜娜") });
	expect(await save([{ ...name, middleName: "Sky" }])).toMatchObject({
		...latin,
		givenName: bilingual("", "Da-Ming Sky"),
	});
	for (const row of [
		{ displayName: "Wang Da-Ming" },
		{ familyName: "Wang" },
		{ ...name, honorificSuffix: "Jr." },
		{ ...name, honorificPrefix: "Dr." },
	])
		expect(await save([row])).toMatchObject(none);
	const kept = await create(person(full));
	expect(await save([name], kept.id)).toMatchObject({ ...latin, name: full });
	expect(await save([name], null, ["familyName", "givenName"])).toMatchObject(none);
	expect(await save([name], null, ["familyName"])).toMatchObject(none);
	expect(await save([name], null, ["givenName"])).toMatchObject(none);
});
it("saves parts through the editor, reads them in HTTP and MCP, and enforces 500 characters", async () => {
	const { ctx } = runtime;
	const first = await create(person(full));
	const client = await signedInApp(runtime);
	const path = `/api/people/${first.id}`;
	expect(await (await client.request(path)).json()).toMatchObject(none);
	expect(contactDetail(first, { limit: 10 })).toMatchObject(none);
	// The editor trims each part like the full name; surrounding spaces are never stored.
	const padded = {
		familyName: bilingual(" 歐陽\u3000", " Wang "),
		givenName: bilingual("\t娜娜 ", " Da-Ming\n"),
	};
	const result = await client.request(path, {
		method: "PUT",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			edit: { ...editFromDetail(first), ...padded },
			baseUpdatedAt: first.updatedAt,
		}),
	});
	expect(result.status).toBe(200);
	expect(await (await client.request(path)).json()).toMatchObject(both);
	expect(contactDetail(await readDetail(ctx.db, first.id), { limit: 10 })).toMatchObject(both);
	for (const field of ["familyName", "givenName"])
		for (const n of [500, 501])
			for (const value of [bilingual("字".repeat(n)), bilingual("", "A".repeat(n))]) {
				expect(personEditSchema.safeParse({ ...person(full), [field]: value }).success).toBe(
					n === 500,
				);
			}
});
it("defaults legacy edits and preserves old creation fingerprints without ignoring new parts", async () => {
	const { familyName, givenName, ...legacy } = person(full);
	const edit = personEditSchema.parse(legacy);
	expect(edit).toMatchObject({ familyName, givenName });
	const save = { edit, baseUpdatedAt: null, clientKey: "test-key-245" };
	const { ctx } = runtime;
	const saved = await savePerson(ctx, null, { ...save, edit: legacy }, "owner");
	expect(await readDetail(ctx.db, saved.id)).toMatchObject(none);
	expect((await savePerson(ctx, null, save, "owner")).id).toBe(saved.id);
	const keys = Object.keys(legacy).concat("local", "latin").sort();
	const hash = createHash("sha256").update(JSON.stringify(legacy, keys)).digest("hex");
	const row = await ctx.db
		.selectFrom("person")
		.select("client_key_hash")
		.where("id", "=", saved.id)
		.executeTakeFirstOrThrow();
	const currentKeys = [...keys, "familyName", "givenName"].sort();
	expect(row.client_key_hash).toBe(
		createHash("sha256").update(JSON.stringify(edit, currentKeys)).digest("hex"),
	);
	await ctx.db
		.updateTable("person")
		.set({ client_key_hash: hash })
		.where("id", "=", saved.id)
		.execute();
	expect((await savePerson(ctx, null, { ...save, edit: legacy }, "owner")).id).toBe(saved.id);
	for (const field of ["familyName", "givenName"] as const)
		for (const script of ["local", "latin"] as const) {
			await expect(
				savePerson(
					ctx,
					null,
					{ ...save, edit: { ...edit, [field]: { ...bilingual(), [script]: "X" } } },
					"owner",
				),
			).rejects.toMatchObject({ code: "conflict" });
		}
});
it("writes matching single-script parts in vCards, role cards, Google CSV and sync, retaining bilingual and stale fallbacks", async () => {
	const options = { ...exportLabelsFor("en"), version: "3.0", layout: "person" } as const;
	for (const [name, n, csv] of [
		[bilingual("", full.latin), "Wang;Da-Ming;;;", "Da-Ming,,Wang,"],
		[bilingual(full.local), "歐陽;娜娜;;;", "娜娜,,歐陽,"],
		[full, "Wang Da-Ming 歐陽娜娜;;;;", "Wang Da-Ming 歐陽娜娜,,,"],
		[bilingual("", "Wang Edited"), "Wang Edited;;;;", "Wang Edited,,,"],
		[bilingual("歐陽星星"), "歐陽星星;;;;", "歐陽星星,,,"],
	] as const) {
		const p = await create(
			person(name, { ...both, identities: [identity({ latin: "Cloud Test" }, [])] }),
		);
		const role = p.identities[0]?.id ?? "";
		expect(contactDetail(p, { limit: 10, roleId: role })).toMatchObject(both);
		const text = toVCards([p], options);
		expect(text).toContain(`\r\nN:${n}\r\n`);
		expect(identityVCard(p, role, options)).toContain(`\r\nN:${n}\r\n`);
		expect(toGoogleCsv([p], options).split("\n")[1]?.startsWith(csv)).toBe(true);
		const [givenName, , familyName] = csv.split(",");
		expect(googlePerson(p, "en").fields.names[0]).toMatchObject({ familyName, givenName });
		const v4 = toVCards([p], { ...options, version: "4.0" });
		const json = parseJsonExport(toJsonExport([p], { exportedAt: p.createdAt, appVersion: "1" }));
		if (name.latin === full.latin) expect(json.people[0]).toMatchObject(name.local ? both : latin);
		if (name.local === full.local) expect(json.people[0]).toMatchObject(name.latin ? both : local);
		if (name === full) {
			expect(v4).toContain(":歐陽;娜娜;;;");
			expect(v4).toContain(":Wang;Da-Ming;;;");
			expect(await fromFile(v4)).toMatchObject({ ...both, name: full });
		}
		if (name.latin.includes("Edited") || name.local.includes("星星")) {
			const { familyName, givenName, ...old } = p;
			expect(text).toBe(toVCards([old], options));
			expect(v4).toBe(toVCards([old], { ...options, version: "4.0" }));
			expect(toGoogleCsv([p], options)).toBe(toGoogleCsv([old], options));
			const meta = { exportedAt: p.createdAt, appVersion: "1" };
			expect(toJsonExport([p], meta)).toBe(toJsonExport([old], meta));
		}
	}
});
it.each([
	{ scenario: "unconfirmed", name: bilingual("", "Wang Da Ming"), stored: none, expected: none },
	{ scenario: "compound surname", name: bilingual(full.local), stored: local, expected: local },
	{ scenario: "edited", name: bilingual("", "Wang Edited"), stored: latin, expected: none },
	{ scenario: "bilingual", name: full, stored: both, expected: none },
])(
	"round trips names ($scenario) through role, QR, owner v4 and Google CSV without inventing parts",
	async ({ name, stored, expected, scenario }) => {
		const options = { ...exportLabelsFor("en"), version: "3.0", audience: "public" } as const;
		const original = await create(
			person(scenario === "edited" ? bilingual("", full.latin) : name, {
				...stored,
				identities: [identity({ latin: "Cloud Test" }, [])],
			}),
		);
		const p =
			scenario === "edited"
				? await savePerson(
						runtime.ctx,
						original.id,
						{
							edit: { ...editFromDetail(original), name },
							baseUpdatedAt: original.updatedAt,
						},
						"owner",
					)
				: original;
		expect(personDetailSchema.parse(p)).toMatchObject({ ...stored, name });
		const role = p.identities[0]?.id ?? "";
		const display = [name.latin, name.local].filter(Boolean).join(" ");
		const qr = renderDigitalCard(p, role, {
			...cardSvgQuerySchema.parse({ script: "latin" }),
			...exportLabelsFor("en"),
		});
		expect(qr.qr).toBe("full");
		for (const file of [identityVCard(p, role, options), qr.qrText]) {
			expect(file).toContain(`\r\nFN:${display}\r\n`);
			expect(await fromFile(file)).toMatchObject({ name, ...expected });
		}
		const owner = toVCards([p], { ...options, version: "4.0", layout: "person" });
		expect(await fromFile(owner)).toMatchObject({
			name,
			...(scenario === "bilingual" ? both : expected),
		});
		const csv = toGoogleCsv([p], options);
		expect(csv.split("\n")[1]?.split(",").slice(0, 3)).toEqual(
			expected === local ? ["娜娜", "", "歐陽"] : [display, "", ""],
		);
		expect(await fromFile(csv)).toMatchObject({ name, ...expected });
	},
);
it("uses the remaining Latin name after QR reduction and keeps a short bilingual QR whole", async () => {
	const query = { ...cardSvgQuerySchema.parse({ script: "latin" }), ...exportLabelsFor("en") };
	for (const [name, n] of [
		[full, "Wang Da-Ming 歐陽娜娜;;;;"],
		[bilingual("字".repeat(480), full.latin), "Wang;Da-Ming;;;"],
		[bilingual("字".repeat(480), "Wang Edited"), "Wang Edited;;;;"],
	] as const) {
		const p = await create(
			person(name, { ...both, identities: [identity({ latin: "Cloud Test" }, [])] }),
		);
		const result = renderDigitalCard(p, p.identities[0]?.id ?? "", query);
		expect(result.qr).toBe(name === full ? "full" : "reduced:second-script");
		expect(result.qrText).toContain(`\r\nN:${n}\r\n`);
	}
});
it("tracks transferred name parts for erasure even when the keeper supplied the full name", async () => {
	const { ctx } = runtime;
	const kept = await create(person(bilingual(full.local)));
	const source = await create(person(bilingual(full.local), local));
	const record = await mergePeople(ctx, kept.id, source.id, "owner");
	const data = transferred(record);
	const values = projectedValues(record.originals, data, record.mergeId);
	expect(values.columns("names", { familyName: "歐陽", givenName: "娜娜" })).toEqual([
		"familyName",
		"givenName",
	]);
	expect(values.copied.filter.hidden("娜娜")).toBe(true);
	expect(values.copied.filter.hidden("歐陽")).toBe(true);
	const merged = await readDetail(ctx.db, kept.id);
	const mapped = googlePerson(merged, "en");
	const groups = sentContributions(
		merged,
		[{ start: record.mergeId, record, data }],
		["names"],
		mapped.fields,
		mapped,
	);
	expect(groups.get(source.id)?.values).toEqual(new Set(["歐陽", "娜娜"]));
});
it("fills against the resulting name, undoes both pairs exactly and erases source values from keeper history", async () => {
	const { ctx } = runtime;
	const kept = await create(person(bilingual(full.local)));
	const source = await create(person(bilingual("不同", full.latin), both));
	await mergePeople(ctx, kept.id, source.id, "owner");
	const merged = await readDetail(ctx.db, kept.id);
	expect(merged).toMatchObject({ ...both, name: full });
	await savePerson(
		ctx,
		kept.id,
		{ edit: { ...editFromDetail(merged), note: "Keeper" }, baseUpdatedAt: merged.updatedAt },
		"owner",
	);
	await undoMergePeople(ctx, source.id, "owner");
	expect(await readDetail(ctx.db, kept.id)).toMatchObject({
		...none,
		name: kept.name,
		note: "Keeper",
	});
	expect(await readDetail(ctx.db, source.id)).toMatchObject({ ...both, name: source.name });
	await deletePerson(ctx, source.id, { deleteCards: true }, "owner");
	const log = await ctx.db.selectFrom("change_log").select(["before_json", "after_json"]).execute();
	for (const part of ["Wang", "Da-Ming", '"歐陽"', '"娜娜"'])
		expect(
			JSON.stringify(
				log.map((row) => [
					JSON.parse(row.before_json ?? "null"),
					JSON.parse(row.after_json ?? "null"),
				]),
			),
		).not.toContain(part);
});
it.each(["file", "person"])(
	"%s merge protects either partial keeper field, fills missing scripts and rejects stale pairs",
	async (method) => {
		for (const original of [
			none,
			{ familyName: bilingual("歐"), givenName: bilingual() },
			{ familyName: bilingual(), givenName: bilingual("陽娜娜") },
			{ familyName: bilingual("歐"), givenName: bilingual("陽娜娜") },
		]) {
			const kept = await create(person(bilingual(full.local), original));
			const source = await create(person(full, both));
			if (method === "file") await fromFile(card("N:歐陽;娜娜;;;\r\nN:Wang;Da-Ming;;;"), kept.id);
			else await mergePeople(runtime.ctx, kept.id, source.id, "owner");
			expect(await readDetail(runtime.ctx.db, kept.id)).toMatchObject({
				familyName: bilingual(original === none ? "歐陽" : original.familyName.local, "Wang"),
				givenName: bilingual(original === none ? "娜娜" : original.givenName.local, "Da-Ming"),
			});
		}
		const other = await create(person(bilingual("別人", "Other Name")));
		if (method === "file") await fromFile(card("N:歐陽;娜娜;;;\r\nN:Wang;Da-Ming;;;"), other.id);
		else await mergePeople(runtime.ctx, other.id, (await create(person(full, both))).id, "owner");
		expect(await readDetail(runtime.ctx.db, other.id)).toMatchObject(none);
	},
);
it("migrates from 0010, upgrades existing people and restores a pre-column ZIP with empty parts", async () => {
	const { ctx } = runtime;
	const id = newId();
	await ctx.withStaging(async (stage) => {
		const versions = await migrateTo(stage, "0010_card_import");
		expect(versions.at(-1)).toBe("0010_card_import");
		const at = ctx.now().toISOString();
		const table = sql.table(stage.schema ? `${stage.schema}.person` : "person");
		await sql`insert into ${table} (id,name_local,name_latin,created_at,updated_at) values (${id},${full.local},${full.latin},${at},${at})`.execute(
			stage.db,
		);
		const path = join(runtime.dataDir, "legacy.zip");
		await writeBackup(
			{ blobs: ctx.blobs, withSnapshot: stage.withSnapshot, config: ctx.config },
			createWriteStream(path),
			{ appVersion: "0.1.0", schemaVersion: "0010_card_import", createdAt: ctx.now() },
		);
		expect(await migrateToLatest(stage)).toEqual([
			"0011_card_search",
			"0012_name_parts",
			"0013_card_research",
			"0014_reading_compare",
		]);
		expect(await readDetail(stage.db, id)).toMatchObject({ name: full, ...none });
		await restoreInstallationBackup(ctx, path);
		expect(await readDetail(ctx.db, id)).toMatchObject({ name: full, ...none });
		expect(
			await ctx.db
				.selectFrom("person")
				.select(["family_local", "family_latin", "given_local", "given_latin"])
				.where("id", "=", id)
				.executeTakeFirst(),
		).toEqual({ family_local: "", family_latin: "", given_local: "", given_latin: "" });
	});
});
it("round trips even mismatching parts through a native backup", async () => {
	const p = await create(person(bilingual("別人"), both));
	const path = join(runtime.dataDir, "current.zip");
	await writeInstallationBackup(runtime.ctx, createWriteStream(path));
	const other = await createTestRuntime();
	try {
		await restoreInstallationBackup(other.ctx, path);
		expect(await readDetail(other.ctx.db, p.id)).toMatchObject(both);
	} finally {
		await other.dispose();
	}
});

it("keeps omitted name parts on a versioned PUT and clears only explicit blanks", async () => {
	const { db } = runtime.ctx;
	const client = await signedInApp(runtime);
	const { familyName, givenName, ...legacy } = person(full, both);
	const send = (path: string, edit: Partial<PersonEdit>, baseUpdatedAt: string | null) =>
		client.request(path, {
			method: baseUpdatedAt === null ? "POST" : "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ edit, baseUpdatedAt }),
		});
	expect(await (await send("/api/people", legacy, null)).json()).toMatchObject(none);
	const first = await create({ ...legacy, familyName, givenName });
	const path = `/api/people/${first.id}`;
	const changed = { ...legacy, note: "Test meeting" };
	const result = await send(path, changed, first.updatedAt);
	expect(result.status).toBe(200);
	const stored = await readDetail(db, first.id);
	expect(stored).toMatchObject({ ...both, note: changed.note });
	expect(await result.json()).toMatchObject(both);
	const history = () =>
		db
			.selectFrom("change_log")
			.select(["before_json", "after_json"])
			.where("entity_id", "=", first.id)
			.where("action", "=", "update")
			.execute();
	const updates = await history();
	expect(updates).toHaveLength(1);
	expect(JSON.parse(updates[0]?.before_json ?? "null")).toEqual(editFromDetail(first));
	expect(JSON.parse(updates[0]?.after_json ?? "null")).toEqual({
		...editFromDetail(first),
		note: changed.note,
	});
	const options = { ...exportLabelsFor("en"), version: "4.0", layout: "person" } as const;
	const vcard = toVCards([stored], options);
	expect(vcard).toContain(":歐陽;娜娜;;;");
	expect(vcard).toContain(":Wang;Da-Ming;;;");
	expect(toGoogleCsv([stored], options).split("\n")[1]).toMatch(/^,,Wang Da-Ming 歐陽娜娜,/);
	const clear = await send(path, { ...changed, givenName: bilingual() }, stored.updatedAt);
	expect(await clear.json()).toMatchObject({ familyName, givenName: bilingual() });
	expect((await send(path, legacy, stored.updatedAt)).status).toBe(409);
	expect(await readDetail(db, first.id)).toMatchObject({ familyName, givenName: bilingual() });
	expect(await history()).toHaveLength(2);
	// An undo uses the complete before document and the latest version.
	const cleared = await readDetail(db, first.id);
	const undone = await send(path, editFromDetail(stored), cleared.updatedAt);
	expect(await undone.json()).toMatchObject(both);
	const restored = await readDetail(db, first.id);
	const other = await send(path, { ...changed, familyName: bilingual() }, restored.updatedAt);
	expect(await other.json()).toMatchObject({ familyName: bilingual(), givenName });
});

it("does not clean omitted fields again and keeps the single-script Google CSV split", async () => {
	const { db } = runtime.ctx;
	const first = await create(person(bilingual(full.local), both));
	await db
		.updateTable("person")
		.set({ family_latin: " Wang ", given_latin: " Da-Ming " })
		.where("id", "=", first.id)
		.execute();
	const { familyName, givenName, ...legacy } = editFromDetail(await readDetail(db, first.id));
	const saved = await savePerson(
		runtime.ctx,
		first.id,
		{ baseUpdatedAt: first.updatedAt, edit: { ...legacy, note: "Test note" } },
		"owner",
	);
	expect(saved).toMatchObject({ familyName, givenName });
	expect(toGoogleCsv([saved], exportLabelsFor("en")).split("\n")[1]).toMatch(/^娜娜,,歐陽,/);
});

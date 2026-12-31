import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { photoBytes, ScriptedFaceEngine } from "../../../test/helpers/faces.ts";
import { contact, person, role, title } from "../../../test/helpers/person-detail.ts";
import { createTestRuntime, TEST_DIALECT } from "../../../test/helpers/runtime.ts";
import { bilingual } from "../../shared/bilingual.ts";
import type { Contact, PersonDetail } from "../../shared/model.ts";
import { CONTACT_KINDS, ORG_KINDS, PHONE_KINDS, TAG_CATEGORIES } from "../../shared/vocab.ts";
import { sha256Hex } from "../blobs/store.ts";
import { applyImport, previewImport } from "../domain/import.ts";
import { normalizeContact } from "../domain/normalize.ts";
import { loadPersonDetails } from "../domain/people-read.ts";
import { toCsv } from "../export/csv.ts";
import { toVCards } from "../export/vcard.ts";
import { normalizePhoto } from "../imaging/normalize.ts";
import { parseImportFile } from "./index.ts";

it.each(["vcf", "csv"])("keeps the v0.1.0 %s import unchanged", (extension) => {
	const fixture = (suffix: string) =>
		readFileSync(
			new URL(`../../../test/fixtures/import/v0.1.0.${extension}${suffix}`, import.meta.url),
		);
	expect(parseImportFile(fixture(""))).toStrictEqual(JSON.parse(fixture(".json").toString()));
});

// Compare the stored person, including ownership by nesting. Tags are a set.
// Ids, timestamps, derived search/dial values, self/status, tag provenance,
// source cards, face data and the photo library are outside both formats.
// For 4.0 we also check the optional PHOTO bytes and their normalized stored JPEG.
function comparable(p: PersonDetail) {
	const points = (entries: Contact[]) =>
		entries.map(({ kind, label, value, valueLatin, extension, isPrimary, status }) => ({
			kind,
			label,
			value,
			valueLatin,
			extension,
			isPrimary,
			status,
		}));
	return {
		name: p.name,
		reading: p.reading,
		nickname: p.nickname,
		note: p.note,
		lastContactedDate: p.lastContactedDate,
		nextFollowupDate: p.nextFollowupDate,
		nextFollowupNote: p.nextFollowupNote,
		tags: p.tags.map(({ category, name }) => [category, name]).sort(),
		contacts: points(p.contacts),
		identities: p.identities.map((r) => ({
			organization: r.organization && { name: r.organization.name, kind: r.organization.kind },
			department: r.department,
			isCurrent: r.isCurrent,
			isPrimary: r.isPrimary,
			startDate: r.startDate,
			endDate: r.endDate,
			note: r.note,
			titles: r.titles.map(({ title, isCurrent }) => ({ title, isCurrent })),
			contacts: points(r.contacts),
		})),
	};
}

const odd = '甲,;\\:"^n🦉，；：／「」\n\nB / C ::: D; E';
function generate(count: number, seed: number) {
	function random(n: number) {
		seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
		return Math.floor((seed / 2 ** 32) * n);
	}
	const pick = (...values: string[]) => values[random(values.length)] ?? "";
	const names = [
		bilingual("山田 たろう", "Taro Yamada"),
		bilingual("김 민지", "Minji Kim"),
		bilingual("王大明"),
		bilingual("", "Jane Doe"),
	];
	return Array.from({ length: count }, (_, i) => {
		const id = String(i);
		if (!i) return person({ id, name: bilingual(), nickname: "Only a nickname" });
		const max = i === 1;
		const field = (prefix: string, length: number) => (max ? prefix.padEnd(length, "字") : prefix);
		const text = () =>
			pick(
				"",
				odd,
				"—",
				"'=literal",
				"=1",
				"a\rb\r\nc",
				"[x]",
				"@desk",
				"Last contacted: 2020-01-01",
			);
		function points(identityId: string | null, n: number) {
			return Array.from({ length: n }, (_, j) => {
				const kind = CONTACT_KINDS[(i + j) % CONTACT_KINDS.length] ?? "other";
				const phone = PHONE_KINDS.includes(kind);
				const raw = phone
					? pick("02 12345678", "0912345678", "123p42", "02 12345678 x3", odd)
					: pick(odd, "A\r\nB", "@line", "—", "mailto:test@example.test", `id${i}; part`);
				const value = n === 100 && j === 0 ? field(raw, 2000) : random(8) ? raw : "";
				const valueLatin =
					!value || kind === "address" || random(4) === 0
						? n === 100
							? field(`West ${odd}`, 2000)
							: `West ${odd}`
						: "";
				const normal = normalizeContact(kind, value || valueLatin, "TW");
				return contact(kind, value, {
					identityId,
					valueLatin,
					normalized: normal.normalized,
					label:
						n === 100 && j === 0
							? field("Desk", 100)
							: pick("", "HomePage", "Desk ext. 99", odd, "New\r\nline"),
					extension: n === 100 && j === 0 ? field("9", 20) : pick("42", "a,b", normal.extension),
					isPrimary: !random(4),
					status: random(3) ? "active" : "retired",
				});
			});
		}
		const identities = Array.from({ length: max ? 100 : random(5) }, (_, j) => {
			const roleId = `${id}-${j}`;
			const full = max && !j;
			const organization =
				random(3) || full
					? {
							id: roleId,
							kind: ORG_KINDS[(i + j) % ORG_KINDS.length] ?? "company",
							name: full
								? bilingual(field("同名", 500), field(roleId, 500))
								: bilingual("同名", roleId + text()),
						}
					: null;
			return role({
				id: roleId,
				organization,
				isCurrent: !!random(2),
				isPrimary: j === 0,
				department: full
					? bilingual(field(odd, 500), field("Lab", 500))
					: bilingual(text(), text()),
				startDate: random(2) ? "2020-02-29" : null,
				endDate: random(2) ? "2026-01-01" : null,
				note: full ? field(odd, 4000) : text(),
				titles: Array.from({ length: full ? 50 : random(6) }, (_, k) =>
					title(
						full ? field(odd, 500) : text(),
						full
							? field("Manager", 500)
							: pick("Lead / Chair", "—", "Manager", "x\r\ny", String(k)),
						!!random(2),
					),
				),
				contacts: points(roleId, full ? 100 : random(5)),
			});
		}).sort(
			(a, b) =>
				Number(b.isPrimary) - Number(a.isPrimary) || Number(b.isCurrent) - Number(a.isCurrent),
		);
		return person({
			id,
			name: max
				? bilingual(field(odd, 500), field("Yamada", 500))
				: (names[i % names.length] ?? bilingual("林")),
			reading: field(pick("やまだ", "김", "ㄨㄤˊ", text()), 200),
			nickname: field(text(), 200),
			note: field(text(), 20000),
			nextFollowupNote: field(text(), 2000),
			lastContactedDate: random(2) ? "2024-02-29" : null,
			nextFollowupDate: random(2) ? "2028-01-01" : null,
			identities,
			contacts: points(null, max ? 100 : random(7)),
			tags: Array.from({ length: max ? 200 : random(7) }, (_, k) => ({
				id: String(k),
				name: max ? field(`Tag${k}`, 60) : k < 2 ? "朋友" : k === 2 ? "starred" : `Tag${k} ${odd}`,
				category: TAG_CATEGORIES[k % TAG_CATEGORIES.length] ?? "custom",
				source: "user" as const,
			})),
		});
	});
}

const count = TEST_DIALECT === "sqlite" ? 320 : 32;
it.each(["4.0", "csv"] as const)(
	`imports ${count} seeded people from %s into a fresh installation`,
	async (format) => {
		const people = generate(count, 0x34cafe);
		const photo = await photoBytes();
		const bytes = Buffer.from(
			format === "csv"
				? toCsv(people)
				: people
						.map((p, i) =>
							toVCards([p], {
								version: "4.0",
								productId: "-//My Network//0.1.0//EN",
								layout: "person",
								prefer: i % 2 ? "latin" : "local",
								language: i % 2 ? "en" : "zh-TW",
								extension: i % 3 === 0 ? "pause" : i % 3 === 1 ? "android" : "label",
								photos: i === 2 ? new Map([[p.id, photo]]) : new Map(),
							}),
						)
						.join(""),
		);
		const runtime = await createTestRuntime({}, { faces: new ScriptedFaceEngine() });
		try {
			const { ctx } = runtime;
			const preview = await previewImport(ctx, bytes);
			expect(preview.unmappedColumns).toEqual([]);
			expect(preview.contacts).toHaveLength(count);
			expect(preview.contacts.flatMap((c) => c.skipped)).toEqual([]);
			const result = await applyImport(
				ctx,
				bytes,
				{
					fileSha256: preview.fileSha256,
					decisions: preview.contacts.map(({ position }) => ({ position, action: "new" })),
				},
				"owner",
			);
			expect(result.failed).toEqual([]);
			const stored = await loadPersonDetails(
				ctx.db,
				result.created.map((c) => {
					expect.assert(c.personId);
					return c.personId;
				}),
			);
			expect(stored).toHaveLength(count);
			for (const [index, copy] of stored.entries()) {
				const source = people[index];
				if (!source) throw new Error("Unexpected person");
				expect(comparable(copy), `person ${index}`).toStrictEqual(comparable(source));
			}
			if (format === "4.0") {
				expect(parseImportFile(bytes).contacts[2]?.photo?.bytes).toEqual(photo);
				expect(stored[2]?.photos.map((p) => p.originalSha)).toEqual([
					sha256Hex((await normalizePhoto(photo)).bytes),
				]);
			} else expect(stored.flatMap((p) => p.photos)).toEqual([]);
		} finally {
			await runtime.dispose();
		}
	},
	90_000,
);

import { existsSync } from "node:fs";
import { join } from "node:path";
import sharp from "sharp";
import { expect, it } from "vitest";
import { FACE_MODEL_FILES } from "../../src/server/face/models.ts";
import { detectCardQuad } from "../../src/server/imaging/detect.ts";
import { normalizePhoto } from "../../src/server/imaging/normalize.ts";
import { displayText } from "../../src/shared/bilingual.ts";
import { personEditSchema } from "../../src/shared/edit.ts";
import { cardExtractionSchema, readFieldPath } from "../../src/shared/extraction.ts";
import { DEFAULT_RELATIONSHIP_TAGS, TAG_CATEGORIES, UI_LANGUAGES } from "../../src/shared/vocab.ts";
import manifest from "../../test/fixtures/faces/manifest.json" with { type: "json" };
import { portraitPainted } from "./capture.ts";
import { renderCard } from "./cards.ts";
import { buildPortraits, selectBlend } from "./faces.ts";
import { network } from "./network.ts";
import { screens } from "./screens.ts";

const today = "2026-12-31";

it("rejects an unpainted photo even when its border is visible", async () => {
	const box = { x: 0, y: 0, width: 80, height: 80 };
	const blank = await sharp({
		create: { width: 76, height: 76, channels: 3, background: "#f1f5f9" },
	})
		.extend(2)
		.png()
		.toBuffer();
	const photo = await sharp("test/fixtures/faces/amelia-earhart-1.jpg")
		.resize(80, 80)
		.png()
		.toBuffer();
	expect(await portraitPainted(blank, box)).toBe(false);
	expect(await portraitPainted(photo, box)).toBe(true);
	// At device scale 2 a portrait in the CSS box x 100–180 sits at x 200–360 of the capture.
	const capture2x = await sharp({
		create: { width: 360, height: 160, channels: 3, background: "#f1f5f9" },
	})
		.composite([{ input: await sharp(photo).resize(160, 160).png().toBuffer(), left: 200, top: 0 }])
		.png()
		.toBuffer();
	const shifted = { x: 100, y: 0, width: 80, height: 80 };
	expect(await portraitPainted(capture2x, shifted, 2)).toBe(true);
	expect(await portraitPainted(capture2x, shifted)).toBe(false);
});

it.each([0, 36, 98])("generates distinct synthetic contacts for seed %i", (seed) => {
	const data = network(seed, today);
	expect(data).toEqual(network(seed, today));
	expect(data).not.toEqual(network(seed + 1, today));
	const { owner, contacts, imported, vcard, drafts } = data;
	const names = [
		displayText(owner.name),
		...contacts.flatMap((p) => p.cards.slice(0, 1).map((c) => displayText(c.reading.person.name))),
		...imported.map((p) => p.name),
	];
	expect(new Set(names).size).toBe(names.length);
	expect(names).not.toContain("");
	expect(vcard.match(/BEGIN:VCARD/g)).toHaveLength(3);
	const cards = [...contacts.flatMap((p) => p.cards), ...drafts];
	const roles = [
		...cards.flatMap((c) => cardExtractionSchema.parse(c.reading).identities),
		...personEditSchema.parse(owner).identities,
	];
	for (const role of roles) {
		expect(role.contacts.find((c) => c.kind === "email")?.value).toMatch(
			/^[a-z.]+@example\.(com|net|org)$/,
		);
		expect(role.contacts.find((c) => c.kind === "mobile")?.value).toMatch(/^0900-000-0\d\d$/);
	}
	for (const person of imported) {
		expect(person.email).toMatch(/^[a-z.]+@example\.(com|net|org)$/);
		expect(person.phone).toMatch(/^0900-000-0\d\d$/);
		expect(vcard).toContain(person.email);
		expect(vcard).toContain(person.phone);
	}
});

it("covers all categories, three organizations, two owner roles and follow-ups across a year boundary", () => {
	const { contacts, owner, drafts } = network(36, today);
	const tags = contacts.flatMap((c) => c.tags);
	expect(new Set(tags.map((t) => t.category))).toEqual(new Set(TAG_CATEGORIES));
	expect(tags.filter((t) => t.category === "relationship").map((t) => t.name)).toEqual(
		expect.arrayContaining([...DEFAULT_RELATIONSHIP_TAGS]),
	);
	expect(contacts.map((c) => c.date)).toEqual(
		expect.arrayContaining(["2026-12-29", today, "2027-01-03"]),
	);
	expect(owner.isSelf).toBe(true);
	expect(owner.identities).toHaveLength(2);
	expect(contacts[0]?.cards.map((c) => c.reading.identities[0]?.organizationKind)).toEqual([
		"company",
		"association",
		"government",
	]);
	const cards = contacts.flatMap((c) => c.cards);
	expect(cards.length).toBeGreaterThanOrEqual(10);
	expect(drafts).toHaveLength(2);
	expect(cards.filter((c) => c.desk)).toHaveLength(2);
	expect(
		cards.flatMap(({ reading }) => reading.uncertain.map((f) => readFieldPath(reading, f.path))),
	).toEqual([expect.stringContaining("潮鐘路")]);
});

it("prints both scripts when present and only the printed script for a single-sided card", async () => {
	const cards = network(36, today).contacts.flatMap((p) => p.cards);
	for (const id of [1, 4, 6]) {
		const card = cards.find((c) => c.design === id);
		expect.assert(card);
		const { front, back } = await renderCard(card);
		expect(await sharp(front).metadata()).toMatchObject({
			format: "jpeg",
			width: 1080,
			height: 648,
		});
		if (id === 1) {
			expect.assert(back);
			expect(await sharp(back).metadata()).toMatchObject({ format: "jpeg" });
			expect(back.equals(front)).toBe(false);
		} else expect(back).toBeNull();
	}
});

it("uses three or more distinct subjects even when multiple fixtures show one person", () => {
	for (let trial = 0; trial < 100; trial++) {
		const files = selectBlend(trial);
		expect(files).toEqual(selectBlend(trial));
		const subjects = files.map(
			(file) => manifest.find((f) => f.file === file && f.expectedFaces === 1)?.person,
		);
		expect(subjects.every(Boolean)).toBe(true);
		expect(new Set(subjects).size).toBe(files.length);
		expect(files.length).toBeGreaterThanOrEqual(3);
	}
});

it("keeps both desk photographs recognizable by the automatic cropper", async () => {
	const cards = network(36, today)
		.contacts.flatMap((p) => p.cards)
		.filter((c) => c.desk);
	for (const card of cards) {
		const { front } = await renderCard(card);
		const { bytes } = await normalizePhoto(front);
		expect((await detectCardQuad(bytes)).method).not.toBe("full-frame");
	}
});

const installed = FACE_MODEL_FILES.every((f) =>
	existsSync(join(import.meta.dirname, "../../models", f.name)),
);
it.runIf(installed)(
	"checks both portrait encodings against all fixture faces and keeps the tint",
	async () => {
		const [portrait] = await buildPortraits(1);
		expect.assert(portrait);
		const { recipe, bytes } = portrait;
		expect(recipe.detected).toBe(1);
		expect(recipe.normalizedDetected).toBe(1);
		expect(recipe.referenceFaces).toBe(manifest.reduce((sum, f) => sum + f.expectedFaces, 0));
		expect(recipe.maxSimilarity).toBeGreaterThan(0);
		expect(recipe.maxSimilarity).toBeLessThan(0.363);
		const { channels } = await sharp(bytes).stats();
		expect(channels[0]?.mean).not.toEqual(channels[2]?.mean);
	},
	// Embeds every fixture face. Alone this takes about 5 s, beside the imaging benchmarks on a
	// shared CI runner up to 30 s.
	120_000,
);

it("indexes every locale and viewport without filename collisions and keeps real detail routes", () => {
	const ids = { person: "P", organization: "O", draft: "D", confirmed: "C" };
	const index = [390, 1440].flatMap((width) =>
		UI_LANGUAGES.flatMap((lang) => screens(ids, width, lang)),
	);
	expect(index).toHaveLength(76);
	expect(new Set(index.map((e) => e.file)).size).toBe(76);
	expect(index).toContainEqual({
		screen: "digital-card",
		file: "digital-card-390-en.png",
		width: 390,
		language: "en",
		title: "Digital card",
		route: "/people/P",
		fullPage: false,
	});
	expect(
		index.filter((e) => e.width === 1440 && e.language === "zh-TW").map((e) => e.route),
	).toEqual([
		"/",
		"/capture",
		"/cards",
		"/cards/D",
		"/cards/C",
		"/people",
		"/people/P",
		"/people/P",
		"/people/P/edit",
		"/organizations",
		"/organizations/O",
		"/tags",
		"/review",
		"/search",
		"/me",
		"/export",
		"/print",
		"/settings",
		"/login",
	]);
	for (const e of index) expect(e.file).toBe(`${e.screen}-${e.width}-${e.language}.png`);
});

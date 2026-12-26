import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";
import { normalizeBilingualPlacement } from "../../shared/bilingual.ts";
import { AppError, badRequest } from "../../shared/errors.ts";
import { CONTACT_KINDS } from "../../shared/vocab.ts";

const text = z.string().default("");
// A reading always comes back with each text on the side its script belongs to, so what was
// typed is placed the same way: an English name typed under "local" is still the "latin" name.
const bilingual = z
	.strictObject({ local: text, latin: text })
	.transform(normalizeBilingualPlacement);
const contact = z
	.strictObject({
		// Required: a number typed without its kind would be scored as "something else".
		kind: z.enum(CONTACT_KINDS),
		value: text,
		valueLatin: text,
		extension: text,
	})
	.transform((typed) => {
		if (typed.kind !== "address") return typed;
		const placed = normalizeBilingualPlacement({ local: typed.value, latin: typed.valueLatin });
		return { ...typed, value: placed.local, valueLatin: placed.latin };
	});
const identity = z.strictObject({
	organization: bilingual.prefault({}),
	department: bilingual.prefault({}),
	titles: z.array(bilingual).default([]),
	contacts: z.array(contact).default([]),
});

// Reject misspelled keys so a typo cannot silently remove facts from the denominator.
export const expectedCardSchema = z.strictObject({
	person: z.strictObject({ name: bilingual.prefault({}) }).prefault({}),
	identities: z.array(identity).default([]),
	sharedContacts: z.array(contact).default([]),
});
export type ExpectedCard = z.infer<typeof expectedCardSchema>;

export interface EvalCase {
	name: string;
	front: string;
	back: string | null;
	expected: ExpectedCard;
}

interface Files {
	front: string[];
	back: string[];
	expected?: string;
}

async function indexFiles(dir: string): Promise<Map<string, Files>> {
	const files = new Map<string, Files>();
	const entries = await readdir(dir, { withFileTypes: true });
	for (const entry of entries) {
		if (!entry.isFile()) continue;
		const file = entry.name;
		const expected = file.endsWith(".expected.json");
		const image = /^(.+?)(\.back)?\.(?:jpe?g|png|webp|heic)$/i.exec(file);
		const name = expected ? file.slice(0, -".expected.json".length) : image?.[1];
		if (!name) continue;
		const item: Files = files.get(name) ?? { front: [], back: [] };
		if (expected) item.expected = file;
		else if (image?.[2]) item.back.push(file);
		else item.front.push(file);
		files.set(name, item);
	}
	return files;
}

export async function loadEvalSet(dir: string): Promise<{ cases: EvalCase[]; problems: string[] }> {
	const root = resolve(dir);
	const files = await indexFiles(root).catch((cause: unknown) => {
		throw new AppError("bad_request", `Cannot read evaluation folder ${root}`, { cause });
	});
	const cases: EvalCase[] = [];
	const problems: string[] = [];
	for (const [name, { front, back, expected }] of [...files].sort(([a], [b]) =>
		a < b ? -1 : a > b ? 1 : 0,
	)) {
		if (expected === undefined) {
			for (const image of [...front, ...back])
				problems.push(`${image} has no ${name}.expected.json`);
			continue;
		}
		if (!front.length) problems.push(`${expected} has no front image`);
		if (front.length > 1 || back.length > 1) {
			problems.push(`${expected} has ambiguous images: ${[...front, ...back].join(", ")}`);
		}
		try {
			const parsed = expectedCardSchema.safeParse(
				JSON.parse(await readFile(join(root, expected), "utf8")),
			);
			if (!parsed.success) {
				problems.push(`${expected}: ${z.prettifyError(parsed.error)}`);
			} else if (front.length === 1 && front[0] && back.length <= 1) {
				cases.push({
					name,
					front: join(root, front[0]),
					back: back[0] ? join(root, back[0]) : null,
					expected: parsed.data,
				});
			}
		} catch (error) {
			problems.push(`${expected}: ${error instanceof Error ? error.message : "Cannot read JSON"}`);
		}
	}
	if (!cases.length) {
		throw badRequest([`No usable evaluation cases in ${root}`, ...problems].join("\n"), {
			problems,
		});
	}
	return { cases, problems };
}

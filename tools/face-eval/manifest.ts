import { readFile } from "node:fs/promises";
import { z } from "zod";
import { badRequest } from "../../src/shared/errors.ts";

const text = z.string().trim().min(1);
const year = z.union([text, z.int().positive()]);
const entry = z
	.strictObject({
		file: z
			.string()
			.refine(
				(name) =>
					name.trim() === name && name !== "" && name !== "." && !/[/\\:\p{Cc}]|\.\./u.test(name),
				"Expected a plain file name without path separators or ..",
			),
		person: text.nullable(),
		personName: text.nullable(),
		expectedFaces: z.int().nonnegative().default(1),
		sourceUrl: z.url(),
		license: text,
		author: text,
		year,
		downloadUrl: z.url().optional(),
		sha256: z
			.string()
			.regex(/^[a-fA-F0-9]{64}$/)
			.toLowerCase()
			.optional(),
		died: year.optional(),
		notes: z.string().optional(),
	})
	.refine(
		(item) => item.expectedFaces !== 1 || (item.person !== null && item.personName !== null),
		"Portraits need a person and personName",
	);

export const manifestSchema = z
	.array(entry)
	.min(1)
	.refine(
		(items) => new Set(items.map((item) => item.file)).size === items.length,
		"Each file must appear only once",
	);
export type Manifest = z.infer<typeof manifestSchema>;

export async function readManifest(path: string) {
	const input = await readFile(path, "utf8");
	let data: unknown;
	try {
		data = JSON.parse(input);
	} catch {
		throw badRequest(`Invalid JSON in ${path}`);
	}
	const result = manifestSchema.safeParse(data);
	if (!result.success)
		throw badRequest(`Invalid manifest ${path}\n${z.prettifyError(result.error)}`);
	return result.data;
}

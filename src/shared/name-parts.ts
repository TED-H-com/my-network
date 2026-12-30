import { type Bilingual, EMPTY_BILINGUAL } from "./bilingual.ts";

type Parts = { family: string; given: string };
type Script = keyof Bilingual;

function normalized(text: string) {
	return text.normalize("NFKC").trim().replace(/\s+/gu, " ");
}

/** Compare normalized spellings only. Exports keep the owner's spelling and spacing. */
export function usableNameParts(
	name: Bilingual,
	family: Bilingual = EMPTY_BILINGUAL,
	given: Bilingual = EMPTY_BILINGUAL,
) {
	const usable: Partial<Record<Script, Parts>> = {};
	for (const script of ["local", "latin"] as const) {
		const f = family[script].trim();
		const g = given[script].trim();
		if (!f || !g) continue;
		const full = normalized(name[script]);
		const forms =
			script === "local" ? [f + g, `${f} ${g}`] : [`${g} ${f}`, `${f} ${g}`, `${f}, ${g}`];
		if (forms.some((form) => normalized(form) === full)) usable[script] = { family: f, given: g };
	}
	return usable;
}

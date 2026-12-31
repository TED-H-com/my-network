import type { PersonEdit } from "../../shared/edit.ts";
import { usableNameParts } from "../../shared/name-parts.ts";

type Parts = Pick<PersonEdit, "familyName" | "givenName">;

/** Never combine one person's family name with another person's given name. */
export function fillNameParts(kept: Parts & Pick<PersonEdit, "name">, incoming: Parts) {
	const usable = usableNameParts(kept.name, incoming.familyName, incoming.givenName);
	for (const script of ["local", "latin"] as const) {
		const parts = usable[script];
		if (!parts || kept.familyName[script] || kept.givenName[script]) continue;
		kept.familyName[script] = parts.family;
		kept.givenName[script] = parts.given;
	}
}

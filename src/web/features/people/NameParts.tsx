import type { PersonDetail } from "../../../shared/model.ts";
import { usableNameParts } from "../../../shared/name-parts.ts";
import { useT } from "../../i18n/index.tsx";

type Names = Pick<PersonDetail, "name" | "familyName" | "givenName">;

export function NamePartsNotice({ person, preview = false }: { person: Names; preview?: boolean }) {
	const t = useT();
	const { name, familyName, givenName } = person;
	const usable = usableNameParts(name, familyName, givenName);
	const scripts = ["local", "latin"] as const;
	const mismatch = scripts.some(
		(script) => !usable[script] && (familyName?.[script].trim() || givenName?.[script].trim()),
	);
	// An export that puts both scripts in one field writes the whole name, so with a name in both
	// scripts the parts apply only where one script is written.
	const both = !!(name.local.trim() && name.latin.trim());
	if (!preview && !mismatch) return null;
	return (
		<div
			aria-live="polite"
			className="space-y-1 text-sm text-ink-secondary [overflow-wrap:anywhere] empty:hidden"
		>
			{preview &&
				scripts.map((script) => {
					const parts = usable[script];
					if (!parts) return null;
					const text = both
						? t(script === "local" ? "people.partsPreviewLocal" : "people.partsPreviewLatin", parts)
						: t("people.partsPreview", parts);
					return <p key={script}>{text}</p>;
				})}
			{preview && both && (usable.local || usable.latin) && <p>{t("people.partsWhole")}</p>}
			{mismatch && <p className="text-warning-700">{t("people.partsMismatch")}</p>}
		</div>
	);
}

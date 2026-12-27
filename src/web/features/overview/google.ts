import type { GooglePart, GoogleValues } from "../../../shared/google.ts";
import type { UiLanguage } from "../../../shared/vocab.ts";
import { en, translate } from "../../i18n/index.tsx";

function part(key: string, value: GooglePart, language: UiLanguage) {
	if (typeof value === "boolean") return translate(language, value ? "admin.yes" : "admin.no");
	if (key === "fullTimeEquivalentMillipercent" && typeof value === "number")
		return new Intl.NumberFormat(language, { style: "percent", maximumFractionDigits: 3 }).format(
			value / 100_000,
		);
	if (typeof value !== "object") return String(value) || "—";
	const { year, month, day } = value;
	if (!month && day)
		return [year || "", translate(language, "overview.googleDay", { day })]
			.filter(Boolean)
			.join(" ");
	if (!year && !month) return "—";
	// A leap year lets February 29 round-trip even when the year is unspecified.
	const date = new Date(0);
	date.setUTCFullYear(year || 2000, (month || 1) - 1, day || 1);
	return new Intl.DateTimeFormat(language, {
		timeZone: "UTC",
		...(year && { year: "numeric" }),
		...(month && { month: "long" }),
		...(day && { day: "numeric" }),
	}).format(date);
}

export function googleValue(
	value: NonNullable<GoogleValues[keyof GoogleValues]>,
	language: UiLanguage,
	received = false,
) {
	if (typeof value === "string") return value;
	if (Array.isArray(value)) return value.join("\n");
	if (value.orderOnly) return translate(language, "overview.googleOrder");
	function rowText(row: Record<string, GooglePart>) {
		return (
			Object.entries(row)
				.map(([key, value]) => {
					const label = Object.hasOwn(en.overview.googleParts, key)
						? translate(
								language,
								`overview.googleParts.${key as keyof typeof en.overview.googleParts}`,
							)
						: key;
					return `${label} · ${part(key, value, language)}`;
				})
				.join("\n") || "—"
		);
	}
	return [
		...value.entries.map(rowText),
		...(value.added ?? []).map(
			(row) =>
				`${translate(language, received ? "overview.googleWasAdded" : "overview.googleAdded")}\n${rowText(row)}`,
		),
		...(value.removed ?? []).map(
			(row) =>
				`${translate(language, received ? "overview.googleWasRemoved" : "overview.googleRemoved")}\n${rowText(row)}`,
		),
	].join("\n\n");
}

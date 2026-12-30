import type { Bilingual } from "../../shared/bilingual.ts";
import { useLanguage } from "../i18n/index.tsx";
import { cx } from "./helpers.tsx";

export type BilingualTextSize = "sm" | "md" | "lg";

export interface ResolvedBilingualDisplay {
	readonly primary: string;
	readonly secondary: string;
}

/**
 * Selects primary and secondary text for a Bilingual value. When only one script is filled, it
 * takes the primary slot and `secondary` is empty so nothing is rendered for the missing side.
 */
export function resolveBilingualDisplay(
	value: Bilingual,
	prefer: "local" | "latin",
): ResolvedBilingualDisplay | null {
	const local = value.local.trim();
	const latin = value.latin.trim();
	if (local === "" && latin === "") return null;
	if (local !== "" && latin !== "") {
		return prefer === "local"
			? { primary: local, secondary: latin }
			: { primary: latin, secondary: local };
	}
	return { primary: local !== "" ? local : latin, secondary: "" };
}

export interface BilingualTextProps {
	readonly value: Bilingual;
	readonly prefer?: "local" | "latin" | undefined;
	readonly size?: BilingualTextSize | undefined;
	readonly inline?: boolean | undefined;
	readonly className?: string | undefined;
}

const PRIMARY_CLASSES: Readonly<Record<BilingualTextSize, string>> = {
	sm: "text-sm font-medium text-ink-primary",
	md: "text-base font-medium text-ink-primary",
	lg: "text-xl font-semibold text-ink-primary",
};

const SECONDARY_CLASSES: Readonly<Record<BilingualTextSize, string>> = {
	sm: "text-xs text-ink-secondary",
	md: "text-[0.8125rem] text-ink-secondary",
	lg: "text-sm text-ink-secondary",
};

export function BilingualText({
	value,
	prefer,
	size = "md",
	inline = false,
	className,
}: BilingualTextProps) {
	const { language } = useLanguage();
	const preferredScript = prefer ?? (language === "en" ? "latin" : "local");
	const resolved = resolveBilingualDisplay(value, preferredScript);
	if (resolved === null) return null;

	if (inline) {
		return (
			<span className={cx("inline-flex flex-wrap items-baseline gap-x-2 gap-y-0.5", className)}>
				<span className={PRIMARY_CLASSES[size]}>{resolved.primary}</span>
				{resolved.secondary !== "" && (
					<span className={SECONDARY_CLASSES[size]}>{resolved.secondary}</span>
				)}
			</span>
		);
	}

	return (
		<span className={cx("flex flex-col leading-snug", className)}>
			<span className={PRIMARY_CLASSES[size]}>{resolved.primary}</span>
			{resolved.secondary !== "" && (
				<span className={cx("mt-0.5", SECONDARY_CLASSES[size])}>{resolved.secondary}</span>
			)}
		</span>
	);
}

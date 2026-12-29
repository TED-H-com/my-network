import type { LucideIcon } from "lucide-react";
import { isValidElement, type ReactNode, useEffect, useState } from "react";

export type IconProp = ReactNode | LucideIcon;

export const fieldBorder =
	"border-control-border hover:border-ink-secondary disabled:border-hairline";

/** Mount an empty live region first, even if the page opens with a message pending. */
export function useLiveRegionReady() {
	const [ready, setReady] = useState(false);
	useEffect(() => setReady(true), []);
	return ready;
}

export function cx(...parts: readonly (string | false | null | undefined)[]): string {
	let result = "";
	for (const part of parts) {
		if (typeof part === "string" && part !== "") {
			result = result === "" ? part : `${result} ${part}`;
		}
	}
	return result;
}

export function renderIcon(icon: IconProp | undefined, className = "size-4 shrink-0"): ReactNode {
	if (icon === undefined || icon === null || typeof icon === "boolean") return null;
	if (isValidElement(icon) || typeof icon === "string" || typeof icon === "number") {
		return icon;
	}
	if (typeof icon === "function" || (typeof icon === "object" && "$$typeof" in icon)) {
		const IconComponent = icon as LucideIcon;
		return <IconComponent className={className} aria-hidden="true" />;
	}
	return icon;
}

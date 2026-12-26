import { User } from "lucide-react";
import { useState } from "react";
import { type Bilingual, hasNonLatinScript, joinBilingual } from "../../shared/bilingual.ts";
import { cx } from "./helpers.tsx";

export type AvatarSize = 32 | 40 | 56 | 96;

export interface AvatarProps {
	readonly src?: string | null | undefined;
	readonly name?: Bilingual | string | undefined;
	readonly alt?: string | undefined;
	readonly size?: AvatarSize | undefined;
	readonly className?: string | undefined;
}

function initialsFromString(raw: string): string {
	const trimmed = raw.trim();
	if (trimmed === "") return "";
	if (hasNonLatinScript(trimmed)) {
		const chars = Array.from(trimmed.replace(/\s+/g, ""));
		return chars[0] ?? "";
	}
	const words = trimmed
		.split(/[\s\-_.]+/u)
		.map((word) => word.trim())
		.filter((word) => word !== "");
	if (words.length === 0) return "";
	const firstChar = Array.from(words[0] ?? "")[0] ?? "";
	if (words.length === 1) return firstChar.toUpperCase();
	const lastChar = Array.from(words.at(-1) ?? "")[0] ?? "";
	return `${firstChar}${lastChar}`.toUpperCase();
}

export function getAvatarInitials(name: Bilingual | string | undefined): string {
	if (name === undefined) return "";
	if (typeof name === "string") return initialsFromString(name);
	if (name.local.trim() !== "") return initialsFromString(name.local);
	if (name.latin.trim() !== "") return initialsFromString(name.latin);
	return "";
}

const SIZE_CLASSES: Readonly<Record<AvatarSize, string>> = {
	32: "size-8 text-xs",
	40: "size-10 text-sm",
	56: "size-14 text-lg",
	96: "size-24 text-2xl",
};

const ICON_SIZES: Readonly<Record<AvatarSize, string>> = {
	32: "size-4",
	40: "size-5",
	56: "size-7",
	96: "size-11",
};

export function Avatar({ src, name, alt, size = 40, className }: AvatarProps) {
	const [failedSrc, setFailedSrc] = useState<string | null>(null);

	const initials = getAvatarInitials(name);
	const resolvedAlt =
		alt ?? (typeof name === "string" ? name.trim() : name !== undefined ? joinBilingual(name) : "");
	const cleanSrc = typeof src === "string" ? src.trim() : "";
	const showImage = cleanSrc !== "" && failedSrc !== cleanSrc;

	return (
		<span
			className={cx(
				"relative inline-flex shrink-0 items-center justify-center overflow-hidden rounded-full",
				"border border-brand-100 bg-surface-tint font-semibold text-brand-700 select-none",
				SIZE_CLASSES[size],
				className,
			)}
		>
			{showImage ? (
				<img
					src={cleanSrc}
					alt={resolvedAlt}
					loading="lazy"
					onError={() => setFailedSrc(cleanSrc)}
					className="size-full object-cover"
				/>
			) : (
				<>
					{initials !== "" ? (
						<span aria-hidden="true">{initials}</span>
					) : (
						<User aria-hidden="true" className={ICON_SIZES[size]} />
					)}
					{resolvedAlt !== "" && <span className="sr-only">{resolvedAlt}</span>}
				</>
			)}
		</span>
	);
}

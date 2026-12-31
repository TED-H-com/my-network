import { X } from "lucide-react";
import type { TagCategory } from "../../shared/vocab.ts";
import { useT } from "../i18n/index.tsx";
import { cx } from "./helpers.tsx";

export const TAG_CATEGORY_STYLES: Readonly<Record<TagCategory, string>> = {
	industry: "bg-brand-50 text-brand-700 border-brand-200",
	function: "bg-indigo-50 text-indigo-700 border-indigo-200",
	region: "bg-teal-50 text-teal-700 border-teal-200",
	expertise: "bg-amber-50 text-amber-800 border-amber-200",
	relationship: "bg-rose-50 text-rose-700 border-rose-200",
	custom: "bg-slate-100 text-slate-700 border-slate-200",
};

export interface TagChipProps {
	readonly label: string;
	readonly category?: TagCategory | undefined;
	readonly removeDisabled?: boolean;
	readonly onRemove?: (() => void) | undefined;
	readonly onClick?: (() => void) | undefined;
	readonly selected?: boolean | undefined;
	readonly className?: string | undefined;
}

export function TagChip({
	label,
	category = "custom",
	removeDisabled = false,
	onRemove,
	onClick,
	selected = false,
	className,
}: TagChipProps) {
	const t = useT();
	const palette = TAG_CATEGORY_STYLES[category];

	if (onClick !== undefined && onRemove === undefined) {
		return (
			<button
				type="button"
				aria-pressed={selected}
				onClick={onClick}
				className={cx(
					"inline-flex min-h-8 items-center gap-1.5 rounded-full border px-3 py-1 text-[0.8125rem] font-medium",
					"transition-colors cursor-pointer select-none",
					palette,
					selected && "ring-2 ring-brand-500 ring-offset-1",
					className,
				)}
			>
				<span>{label}</span>
			</button>
		);
	}

	return (
		<span
			className={cx(
				"inline-flex min-h-8 items-center gap-1 rounded-full border pl-3 text-[0.8125rem] font-medium",
				onRemove !== undefined ? "pr-1" : "pr-3",
				palette,
				className,
			)}
		>
			{onClick !== undefined ? (
				<button
					type="button"
					aria-pressed={selected}
					onClick={onClick}
					className="py-1 text-left cursor-pointer"
				>
					{label}
				</button>
			) : (
				<span className="py-1">{label}</span>
			)}
			{onRemove !== undefined && (
				<button
					type="button"
					aria-label={t("common.removeItem", { name: label })}
					title={t("common.removeItem", { name: label })}
					disabled={removeDisabled}
					onClick={onRemove}
					className={cx(
						"relative inline-flex size-6 items-center justify-center rounded-full",
						"hover:bg-tag-hover transition-colors cursor-pointer",
						"after:absolute after:-inset-2 after:content-['']",
					)}
				>
					<X aria-hidden="true" className="size-3.5" />
				</button>
			)}
		</span>
	);
}

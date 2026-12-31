import type { ButtonHTMLAttributes, Ref } from "react";
import type { ButtonSize, ButtonVariant } from "./Button.tsx";
import { cx, type IconProp, renderIcon } from "./helpers.tsx";
import { Spinner } from "./Spinner.tsx";

export interface IconButtonProps
	extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "type" | "children"> {
	readonly ref?: Ref<HTMLButtonElement> | undefined;
	readonly type?: "button" | "submit" | "reset" | undefined;
	readonly icon: IconProp;
	readonly label: string;
	readonly variant?: ButtonVariant | undefined;
	readonly size?: ButtonSize | undefined;
	readonly loading?: boolean | undefined;
}

const VARIANT_CLASSES: Readonly<Record<ButtonVariant, string>> = {
	primary:
		"bg-brand-700 text-on-accent border border-transparent hover:bg-brand-900 active:bg-brand-900",
	secondary:
		"bg-surface text-ink-primary border border-control-border hover:bg-surface-subtle active:bg-surface-muted",
	ghost:
		"bg-transparent text-ink-secondary border border-transparent hover:bg-surface-muted hover:text-ink-primary active:bg-hairline",
	danger:
		"bg-danger-50 text-danger-700 border border-danger-200 hover:bg-danger-200/50 active:bg-danger-200",
};

const SIZE_CLASSES: Readonly<Record<ButtonSize, string>> = {
	sm: "size-11",
	md: "size-11",
	lg: "size-12",
};

export function IconButton({
	ref,
	type = "button",
	icon,
	label,
	variant = "ghost",
	size = "md",
	loading = false,
	disabled = false,
	className,
	...rest
}: IconButtonProps) {
	const isDisabled = disabled || loading;

	return (
		<button
			ref={ref}
			type={type}
			aria-label={label}
			title={label}
			disabled={isDisabled}
			aria-busy={loading || undefined}
			className={cx(
				"inline-flex shrink-0 items-center justify-center rounded-[var(--radius-control)]",
				"transition-colors select-none cursor-pointer",
				"disabled:opacity-55 disabled:cursor-not-allowed",
				VARIANT_CLASSES[variant],
				SIZE_CLASSES[size],
				className,
			)}
			{...rest}
		>
			{loading ? (
				<Spinner size="sm" decorative />
			) : (
				renderIcon(icon, size === "lg" ? "size-5 shrink-0" : "size-[18px] shrink-0")
			)}
		</button>
	);
}

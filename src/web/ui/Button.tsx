import type { ButtonHTMLAttributes, ReactNode, Ref } from "react";
import { cx, type IconProp, renderIcon } from "./helpers.tsx";
import { Spinner } from "./Spinner.tsx";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";
export type ButtonSize = "sm" | "md" | "lg";

export interface ButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "type"> {
	readonly ref?: Ref<HTMLButtonElement> | undefined;
	readonly type?: "button" | "submit" | "reset" | undefined;
	readonly variant?: ButtonVariant | undefined;
	readonly size?: ButtonSize | undefined;
	readonly loading?: boolean | undefined;
	readonly leadingIcon?: IconProp | undefined;
	readonly fullWidth?: boolean | undefined;
	readonly children?: ReactNode | undefined;
}

const VARIANT_CLASSES: Readonly<Record<ButtonVariant, string>> = {
	primary:
		"bg-brand-700 text-on-accent border border-transparent hover:bg-brand-900 active:bg-brand-900",
	secondary:
		"bg-surface text-ink-primary border border-control-border hover:bg-surface-subtle active:bg-surface-muted",
	ghost:
		"bg-transparent text-ink-secondary border border-transparent hover:bg-surface-muted hover:text-ink-primary active:bg-hairline",
	danger:
		"bg-danger-600 text-on-accent border border-transparent hover:bg-danger-700 active:bg-danger-800",
};

const SIZE_CLASSES: Readonly<Record<ButtonSize, string>> = {
	sm: "min-h-11 px-3.5 py-2 text-sm gap-1.5",
	md: "min-h-11 px-4 py-2.5 text-base gap-2",
	lg: "min-h-12 px-5 py-3 text-base gap-2.5",
};

export function Button({
	ref,
	type = "button",
	variant = "primary",
	size = "md",
	loading = false,
	leadingIcon,
	fullWidth = false,
	disabled = false,
	className,
	children,
	...rest
}: ButtonProps) {
	const isDisabled = disabled || loading;

	return (
		<button
			ref={ref}
			type={type}
			disabled={isDisabled}
			aria-busy={loading || undefined}
			className={cx(
				"inline-flex items-center justify-center rounded-[var(--radius-control)] font-medium",
				"transition-colors select-none cursor-pointer",
				"disabled:opacity-55 disabled:cursor-not-allowed",
				VARIANT_CLASSES[variant],
				SIZE_CLASSES[size],
				fullWidth && "w-full",
				className,
			)}
			{...rest}
		>
			{loading ? (
				<Spinner size="sm" decorative />
			) : (
				renderIcon(leadingIcon, size === "sm" ? "size-4 shrink-0" : "size-[18px] shrink-0")
			)}
			{children !== undefined && <span>{children}</span>}
		</button>
	);
}

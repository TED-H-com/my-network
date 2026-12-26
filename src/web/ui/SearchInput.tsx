import { Search, X } from "lucide-react";
import {
	type InputHTMLAttributes,
	type KeyboardEvent,
	useCallback,
	useEffect,
	useId,
	useRef,
	useState,
} from "react";
import { useT } from "../i18n/index.tsx";
import { cx } from "./helpers.tsx";

export interface SearchInputProps
	extends Omit<InputHTMLAttributes<HTMLInputElement>, "type" | "value" | "defaultValue"> {
	readonly value?: string | undefined;
	readonly defaultValue?: string | undefined;
	readonly onValueChange?: ((value: string) => void) | undefined;
	readonly onSearch?: ((query: string) => void) | undefined;
	readonly debounceMs?: number | undefined;
	readonly label?: string | undefined;
}

export function SearchInput({
	id,
	value,
	defaultValue = "",
	onValueChange,
	onSearch,
	debounceMs = 250,
	placeholder,
	label,
	disabled = false,
	className,
	onKeyDown,
	...rest
}: SearchInputProps) {
	const t = useT();
	const generatedId = useId();
	const inputId = id ?? generatedId;
	const inputRef = useRef<HTMLInputElement>(null);

	const isControlled = value !== undefined;
	const [internalValue, setInternalValue] = useState(defaultValue);
	const currentValue = isControlled ? value : internalValue;

	const onSearchRef = useRef(onSearch);
	onSearchRef.current = onSearch;
	const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const mountedRef = useRef(false);

	const clearPendingTimer = useCallback(() => {
		if (timerRef.current !== null) {
			clearTimeout(timerRef.current);
			timerRef.current = null;
		}
	}, []);

	useEffect(() => {
		if (!mountedRef.current) {
			mountedRef.current = true;
			return;
		}
		if (onSearchRef.current === undefined) return;
		clearPendingTimer();
		timerRef.current = setTimeout(() => {
			timerRef.current = null;
			onSearchRef.current?.(currentValue);
		}, debounceMs);
		return clearPendingTimer;
	}, [currentValue, debounceMs, clearPendingTimer]);

	const updateValue = (next: string, flushImmediate = false) => {
		if (!isControlled) setInternalValue(next);
		onValueChange?.(next);
		if (flushImmediate) {
			clearPendingTimer();
			onSearchRef.current?.(next);
		}
	};

	const handleClear = () => {
		updateValue("", true);
		inputRef.current?.focus();
	};

	const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
		onKeyDown?.(event);
		if (event.defaultPrevented) return;
		if (event.key === "Enter") {
			clearPendingTimer();
			onSearchRef.current?.(currentValue);
		} else if (event.key === "Escape" && currentValue !== "") {
			event.preventDefault();
			handleClear();
		}
	};

	const resolvedPlaceholder = placeholder ?? t("common.searchPlaceholder");
	const resolvedAriaLabel = label ?? resolvedPlaceholder;

	return (
		<div className={cx("relative flex items-center", className)}>
			<Search
				aria-hidden="true"
				className="pointer-events-none absolute left-3.5 size-[18px] text-ink-tertiary"
			/>
			<input
				ref={inputRef}
				id={inputId}
				type="search"
				value={currentValue}
				disabled={disabled}
				placeholder={resolvedPlaceholder}
				aria-label={resolvedAriaLabel}
				onChange={(event) => updateValue(event.target.value)}
				onKeyDown={handleKeyDown}
				className={cx(
					"min-h-11 w-full rounded-[var(--radius-control)] border border-hairline bg-surface",
					"py-2.5 pl-10 pr-11 text-base text-ink-primary placeholder:text-ink-tertiary",
					"transition-colors hover:border-hairline-strong focus:border-brand-500",
					"disabled:bg-surface-subtle disabled:text-ink-tertiary disabled:cursor-not-allowed",
					"[&::-webkit-search-cancel-button]:hidden",
				)}
				{...rest}
			/>
			{currentValue !== "" && !disabled && (
				<button
					type="button"
					aria-label={t("common.clear")}
					title={t("common.clear")}
					onClick={handleClear}
					className={cx(
						"absolute right-1 inline-flex size-9 items-center justify-center rounded-lg",
						"text-ink-secondary hover:bg-surface-muted hover:text-ink-primary cursor-pointer",
					)}
				>
					<X aria-hidden="true" className="size-4" />
				</button>
			)}
		</div>
	);
}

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
import { TextField } from "./TextField.tsx";
import { type TextLimitOptions, textLimit } from "./textLimits.tsx";

export interface SearchInputProps
	extends Omit<InputHTMLAttributes<HTMLInputElement>, "type" | "value" | "defaultValue">,
		TextLimitOptions {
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
	maxLength,
	lengthUnit,
	trimForLimit = true,
	onCompositionStart,
	onCompositionEnd,
	...rest
}: SearchInputProps) {
	const t = useT();
	const generatedId = useId();
	const inputId = id ?? generatedId;
	const inputRef = useRef<HTMLInputElement>(null);

	const isControlled = value !== undefined;
	const [internalValue, setInternalValue] = useState(defaultValue);
	const currentValue = isControlled ? value : internalValue;
	const [composing, setComposing] = useState(false);
	const limits = { maxLength, lengthUnit, trimForLimit };
	const paused = composing || !!textLimit(currentValue, limits, composing);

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
		if (paused || onSearchRef.current === undefined) return;
		clearPendingTimer();
		timerRef.current = setTimeout(() => {
			timerRef.current = null;
			onSearchRef.current?.(currentValue);
		}, debounceMs);
		return clearPendingTimer;
	}, [currentValue, debounceMs, clearPendingTimer, paused]);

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
		if (event.nativeEvent.isComposing || composing) return;
		if (paused && event.key === "Enter") {
			event.preventDefault();
			return;
		}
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
		<TextField
			{...rest}
			ref={inputRef}
			id={inputId}
			type="search"
			value={currentValue}
			disabled={disabled}
			{...limits}
			placeholder={resolvedPlaceholder}
			aria-label={resolvedAriaLabel}
			onValueChange={(next) => updateValue(next)}
			onCompositionStart={(event) => {
				clearPendingTimer();
				setComposing(true);
				onCompositionStart?.(event);
			}}
			onCompositionEnd={(event) => {
				setComposing(false);
				onCompositionEnd?.(event);
			}}
			onKeyDown={handleKeyDown}
			containerClassName={className}
			className="[&::-webkit-search-cancel-button]:hidden"
			leading={<Search aria-hidden="true" className="size-[18px]" />}
			trailing={
				currentValue !== "" && !disabled ? (
					<button
						type="button"
						aria-label={t("common.clear")}
						title={t("common.clear")}
						onClick={handleClear}
						className="inline-flex size-11 items-center justify-center rounded-lg text-ink-secondary hover:bg-surface-muted hover:text-ink-primary cursor-pointer"
					>
						<X aria-hidden="true" className="size-4" />
					</button>
				) : undefined
			}
		/>
	);
}

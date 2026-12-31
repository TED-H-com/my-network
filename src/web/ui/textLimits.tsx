import {
	type ChangeEvent,
	type CompositionEvent,
	createContext,
	type ReactNode,
	type Ref,
	useCallback,
	useContext,
	useImperativeHandle,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { z } from "zod";
import { useT } from "../i18n/index.tsx";
import { Button, type ButtonProps } from "./Button.tsx";

type Field = HTMLInputElement | HTMLTextAreaElement;
type Register = (field: Field) => () => void;
const RegisterField = createContext<Register | null>(null);
const FirstInvalid = createContext<Field | null>(null);

/** Save actions outside native forms need the same focus behaviour as constraint validation. */
export function TextLimitScope({ children }: { children: ReactNode }) {
	const [fields, setFields] = useState<Field[]>([]);
	const register = useCallback((field: Field) => {
		setFields((current) => [...current, field]);
		return () => setFields((current) => current.filter((item) => item !== field));
	}, []);
	let first: Field | null = null;
	for (const field of fields) {
		if (!first || first.compareDocumentPosition(field) & Node.DOCUMENT_POSITION_PRECEDING)
			first = field;
	}
	return (
		<RegisterField value={register}>
			<FirstInvalid value={first}>{children}</FirstInvalid>
		</RegisterField>
	);
}

export function useOverLimitField() {
	return useContext(FirstInvalid);
}

/** An otherwise disabled Save can still take the owner to the field that needs correction. */
export function LimitButton(props: ButtonProps) {
	const field = useOverLimitField();
	if (!field) return <Button {...props} />;
	return (
		<Button
			{...props}
			disabled={false}
			onClick={(event) => {
				event.preventDefault();
				field.focus();
			}}
		/>
	);
}

export interface TextLimitOptions {
	maxLength?: number | undefined;
	/** Zod string maxima count code points. Some endpoints also check String.length. */
	readonly lengthUnit?: "codePoint" | "utf16" | undefined;
	/** Measure the schema's trimmed value without changing the control or its callbacks. */
	readonly trimForLimit?: boolean | undefined;
}

export function textLimit(
	value: string,
	{ maxLength: max, lengthUnit, trimForLimit }: TextLimitOptions,
	composing: boolean,
) {
	if (composing || max === undefined || value.length <= max) return null;
	const text = trimForLimit ? value.trim() : value;
	const length = lengthUnit === "utf16" ? text.length : z.util.codePointLength(text);
	return length > max ? { length, max } : null;
}

interface TextProps<T extends Field> extends TextLimitOptions {
	ref?: Ref<T> | undefined;
	value?: string | number | readonly string[] | undefined;
	defaultValue?: string | number | readonly string[] | undefined;
	onValueChange?: ((value: string) => void) | undefined;
	onChange?: ((event: ChangeEvent<T>) => void) | undefined;
	onCompositionStart?: ((event: CompositionEvent<T>) => void) | undefined;
	onCompositionEnd?: ((event: CompositionEvent<T>) => void) | undefined;
}

/** Keep provisional IME text out of form validation. */
export function useTextLimit<T extends Field>(props: TextProps<T>, search = false) {
	const t = useT();
	const register = useContext(RegisterField);
	const ref = useRef<T>(null);
	useImperativeHandle(props.ref, () => ref.current as T, []);
	const [typed, setTyped] = useState(String(props.defaultValue ?? ""));
	const [composition, setComposition] = useState<string | null>(null);
	const value = composition ?? props.value ?? typed;
	const over = textLimit(String(value), props, composition !== null);
	const key =
		props.lengthUnit === "utf16"
			? search
				? "common.searchTooLongUtf16"
				: "common.textTooLongUtf16"
			: search
				? "common.searchTooLong"
				: "common.textTooLong";
	const message = over && t(key, over);
	useLayoutEffect(() => {
		ref.current?.setCustomValidity(message ?? "");
	}, [message]);
	const invalid = !!over && !search;
	useLayoutEffect(() => {
		return invalid && ref.current ? register?.(ref.current) : undefined;
	}, [invalid, register]);

	function commit(next: string) {
		if (props.value === undefined) setTyped(next);
		props.onValueChange?.(next);
	}
	return {
		message,
		control: {
			ref,
			value: props.value === undefined ? undefined : value,
			defaultValue: props.defaultValue,
			onChange(event: ChangeEvent<T>) {
				props.onChange?.(event);
				if (composition !== null) setComposition(event.target.value);
				else commit(event.target.value);
			},
			onCompositionStart(event: CompositionEvent<T>) {
				setComposition(event.currentTarget.value);
				props.onCompositionStart?.(event);
			},
			onCompositionEnd(event: CompositionEvent<T>) {
				setComposition(null);
				commit(event.currentTarget.value);
				props.onCompositionEnd?.(event);
			},
		},
	};
}

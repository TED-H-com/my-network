import { useLayoutEffect, useRef } from "react";

/** Resolve the target after React has attached the new refs. Leave initial focus alone. */
export function useFocusOnChange<T>(value: T, target: () => HTMLElement | null | undefined) {
	const last = useRef(value);
	useLayoutEffect(() => {
		const previous = last.current;
		last.current = value;
		if (previous !== value) target()?.focus();
	}, [value, target]);
}

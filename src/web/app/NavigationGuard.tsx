import { createContext, type ReactNode, type RefObject, useLayoutEffect, useRef } from "react";

type Guard = (event: Event) => void;

export const NavigationGuard = createContext<RefObject<Guard | null> | null>(null);

export function NavigationGuardProvider({ children }: { children: ReactNode }) {
	const guard = useRef<Guard | null>(null);
	// Chromium can deliver native window popstate in registration order even for
	// capture listeners. Subscribe before Wouter's passive subscription can unmount
	// the editor. Only the active editor supplies a guard.
	useLayoutEffect(() => {
		const check = (event: Event) => guard.current?.(event);
		window.addEventListener("popstate", check, true);
		window.addEventListener("pushState", check, true);
		return () => {
			window.removeEventListener("popstate", check, true);
			window.removeEventListener("pushState", check, true);
		};
	}, []);
	return <NavigationGuard.Provider value={guard}>{children}</NavigationGuard.Provider>;
}

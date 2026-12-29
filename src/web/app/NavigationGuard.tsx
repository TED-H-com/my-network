import {
	createContext,
	type ReactNode,
	type RefObject,
	useContext,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { useLocation } from "wouter";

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

interface LeaveTarget {
	path: string;
	delta: number;
}

export function useLeaveGuard(dirty: boolean, busy: boolean) {
	const [, go] = useLocation();
	const guard = useContext(NavigationGuard);
	const [leave, setLeave] = useState<LeaveTarget | null>(null);
	const bypass = useRef(false);
	function navigate(path: string, delta = 0) {
		bypass.current = true;
		if (delta) history.go(delta);
		else go(path);
	}
	useLayoutEffect(() => {
		if (!guard || (!dirty && !busy)) return;
		const current = location.pathname + location.search;
		let entry = window.navigation?.currentEntry;
		let returning: LeaveTarget | null = null;
		guard.current = (event) => {
			const target = location.pathname + location.search;
			if (bypass.current || target === "/login" || target === "/setup") return;
			if (current === target) {
				entry = window.navigation?.currentEntry;
				if (returning && !busy) setLeave(returning);
				returning = null;
				return;
			}
			event.stopImmediatePropagation();
			// Undo a traversal before showing the prompt. Replacing the destination
			// with this page would consume Back and leave Forward pointing at itself.
			const next = window.navigation?.currentEntry;
			if (event.type === "popstate" && entry && next && entry.index !== next.index) {
				const delta = next.index - entry.index;
				returning = { path: target, delta };
				history.go(-delta);
				return;
			}
			// In-app pushes and browsers without history indices.
			history.replaceState(null, "", current);
			entry = window.navigation?.currentEntry;
			if (!busy) setLeave({ path: target, delta: 0 });
		};
		const unload = (event: BeforeUnloadEvent) => {
			if (!bypass.current) {
				event.preventDefault();
				event.returnValue = true;
			}
		};
		window.addEventListener("beforeunload", unload);
		return () => {
			window.removeEventListener("beforeunload", unload);
			guard.current = null;
		};
	}, [guard, dirty, busy]);
	return { navigate, leave, setLeave };
}

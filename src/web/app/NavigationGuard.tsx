// One editor entry, one proposed entry or held link, one question. A change of
// query or fragment moves the editor without changing its draft or its question.
// Only Discard or a successful save releases edits and commits the leave once,
// using the position at approval, never a distance saved with the question.
// Push the address if the target was cut off. Stay and failure leave both
// neighbors intact except when recovery cannot locate the editor. The return
// belongs to the provider so hiding the owner drops every decision immediately
// but sign-in still waits for the editor's slot.
import {
	createContext,
	type ReactNode,
	useContext,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { navigate, useLocationProperty } from "wouter/use-browser-location";

type Continue = () => void;
type Entry = ReturnType<typeof entry>;
type Target = { entry: Entry; link?: never } | { link: Continue; entry?: never };

interface Guard {
	request: (target: Target) => void;
	pushed: (index: number) => void;
	proceed: () => void;
	approve: (action?: Target) => void;
	stay: () => void;
	replay: string | undefined;
}

function position(): number | undefined {
	const index: unknown = window.navigation?.currentEntry?.index ?? history.state?.myNetworkPosition;
	return typeof index === "number" ? index : undefined;
}

// The initial document and native fragment links don't go through Wouter. Stamp
// them too, without dispatching a second router event or losing caller state.
function stamp(index: number) {
	History.prototype.replaceState.call(history, { ...history.state, myNetworkPosition: index }, "");
}

function entry(index: number) {
	return {
		path: location.pathname,
		search: location.search,
		url: location.href,
		state: history.state,
		index,
		native: window.navigation?.currentEntry,
	};
}

function entryIndex(slot: Entry) {
	return slot.native?.index ?? slot.index;
}

// Mirror NavigationHistoryEntry.index after a push disposes Forward entries.
// A fragment link on an intermediate page can even replace the editor itself.
function truncate(slot: Entry | undefined, first: number) {
	if (slot && slot.index >= first) slot.index = -1;
}

interface Navigation {
	current: Guard | null;
	accepted: Entry;
	returning: boolean;
}

const NavigationGuard = createContext<Navigation | null>(null);

function listen(navigation: Navigation) {
	let index = position() ?? 0;
	if (position() === undefined) stamp(index);
	navigation.accepted = entry(index);
	let previousPath = location.pathname;
	let timer: number | undefined;

	function recover() {
		// No reliable distance. Keep the unknown destination and put the
		// editor immediately after it. The push also completes the return.
		const editor = navigation.accepted;
		history.pushState(editor.state, "", editor.url);
	}

	// A second Back can cancel the return without another popstate, e.g.
	// after refusing a document unload. Retry from the actual entry while
	// both positions exist. A slow or cancelled return cannot justify a push.
	function restore() {
		const editor = entryIndex(navigation.accepted);
		const here = position();
		if (here === undefined || editor === -1) {
			recover();
			return;
		}
		history.go(editor - here);
		timer = window.setTimeout(restore, 250);
	}

	function check(event: Event) {
		const guard = navigation.current;
		const traversal = event.type === "popstate";
		if (!window.navigation?.currentEntry) {
			if (
				event.type === "pushState" ||
				(traversal && previousPath === location.pathname && position() === undefined)
			) {
				stamp(index + 1);
				truncate(navigation.accepted, index + 1);
				guard?.pushed(index + 1);
			} else if (event.type === "replaceState") {
				stamp(index);
			}
		}
		index = position() ?? index;
		previousPath = location.pathname;
		if (traversal && location.pathname !== navigation.accepted.path) {
			if (navigation.returning) return;
			if (guard && guard.replay !== location.href) {
				navigation.returning = true;
				// For an unnumbered address, index is the base from which
				// recover() will number the new editor entry.
				guard.request({ entry: entry(index) });
				restore();
				return;
			}
		}
		navigation.accepted = entry(index);
		// Any accepted editor entry settles a return, including a different
		// query or fragment. With no decision, proceed does nothing.
		clearTimeout(timer);
		navigation.returning = false;
		guard?.proceed();
	}
	// HTML "update document for history step application" fires popstate
	// before queuing hashchange for both fragment links and traversals.
	const events = ["popstate", "pushState", "replaceState"];
	for (const event of events) window.addEventListener(event, check, true);
	return () => {
		clearTimeout(timer);
		for (const event of events) window.removeEventListener(event, check, true);
	};
}

export function NavigationGuardProvider({ children }: { children: ReactNode }) {
	const [navigation] = useState<Navigation>(() => ({
		current: null,
		accepted: entry(position() ?? 0),
		returning: false,
	}));
	useLayoutEffect(() => listen(navigation), [navigation]);
	return <NavigationGuard.Provider value={navigation}>{children}</NavigationGuard.Provider>;
}

// Between popstate and its reversal the browser location is an entry the owner
// has not left for. It differs from the accepted entry only while `returning`
// is set, so the owner screen must not act on the location during a return.
export function useGuardedLocation() {
	const navigation = useContext(NavigationGuard);
	const path = useLocationProperty(() => location.pathname);
	const search = useLocationProperty(() => location.search);
	const returning = useLocationProperty(() => navigation?.returning);
	return { path, search, returning };
}

export function useGuardedNavigate(): typeof navigate {
	const navigation = useContext(NavigationGuard);
	return (to, options) => {
		const commit = () => navigate(to, options);
		if (navigation?.current && new URL(to, location.href).pathname !== navigation.accepted.path) {
			navigation.current.request({ link: commit });
		} else commit();
	};
}

export function useLeaveGuard(dirty: boolean, busy: boolean) {
	const navigation = useContext(NavigationGuard);
	const [question, setQuestion] = useState<Guard | null>(null);
	const returning = useLocationProperty(() => navigation?.returning);
	const blocked = dirty || busy || returning;
	const saving = useRef(busy);
	useLayoutEffect(() => {
		saving.current = busy;
	}, [busy]);

	useLayoutEffect(() => {
		if (!navigation || !blocked) return;
		let target: Target | null = null;
		let approved = false;

		const guard: Guard = {
			replay: undefined,
			request(next) {
				if (saving.current || target) return;
				target = next;
				guard.proceed();
			},
			pushed(index) {
				truncate(target?.entry, index);
			},
			approve(action) {
				target = action ?? target;
				approved = true;
				guard.proceed();
			},
			proceed() {
				if (navigation.returning || !target) return;
				if (!approved) {
					setQuestion(guard);
					return;
				}
				const next = target;
				guard.stay();
				if (next.link) {
					next.link();
					return;
				}
				const index = entryIndex(next.entry);
				if (index === -1) navigate(next.entry.url);
				else {
					guard.replay = next.entry.url;
					// The return has settled. Read the latest editor position.
					history.go(index - entryIndex(navigation.accepted));
				}
			},
			stay() {
				target = null;
				approved = false;
				setQuestion(null);
			},
		};
		navigation.current = guard;
		const unload = (event: BeforeUnloadEvent) => {
			event.preventDefault();
			event.returnValue = true;
		};
		window.addEventListener("beforeunload", unload);
		return () => {
			window.removeEventListener("beforeunload", unload);
			navigation.current = null;
			guard.stay();
		};
	}, [navigation, blocked]);
	function go(path: string) {
		if (navigation?.current) navigation.current.approve({ link: () => navigate(path) });
		else navigate(path);
	}
	return {
		leave: !busy && question ? () => question.approve() : null,
		stay: () => question?.stay(),
		navigate: go,
	};
}

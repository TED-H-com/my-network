import {
	createContext,
	type ReactNode,
	useContext,
	useEffect,
	useId,
	useMemo,
	useSyncExternalStore,
} from "react";
import { useLocation } from "wouter";

export type PageBackTarget = string | (() => void) | boolean;

export interface PageHeaderConfig {
	readonly title?: ReactNode | undefined;
	readonly back?: PageBackTarget | undefined;
	readonly actions?: ReactNode | undefined;
}

type HeaderSnapshot = PageHeaderConfig & { readonly path?: string };
const EMPTY_HEADER: HeaderSnapshot = Object.freeze({});

interface PageHeaderStore {
	readonly subscribe: (listener: () => void) => () => void;
	readonly getSnapshot: () => HeaderSnapshot;
	readonly set: (ownerId: string, path: string, config: PageHeaderConfig) => void;
	readonly clear: (ownerId: string) => void;
}

function createPageHeaderStore(): PageHeaderStore {
	let currentOwner: string | null = null;
	let snapshot: HeaderSnapshot = EMPTY_HEADER;
	const listeners = new Set<() => void>();

	const notify = () => {
		for (const listener of listeners) {
			listener();
		}
	};

	return {
		subscribe(listener) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		getSnapshot() {
			return snapshot;
		},
		set(ownerId, path, config) {
			currentOwner = ownerId;
			if (
				snapshot.path === path &&
				snapshot.title === config.title &&
				snapshot.back === config.back &&
				snapshot.actions === config.actions
			) {
				return;
			}
			snapshot = { path, title: config.title, back: config.back, actions: config.actions };
			notify();
		},
		clear(ownerId) {
			if (currentOwner === ownerId) {
				currentOwner = null;
				snapshot = EMPTY_HEADER;
				notify();
			}
		},
	};
}

const PageHeaderContext = createContext<PageHeaderStore | null>(null);

export interface PageHeaderProviderProps {
	readonly children: ReactNode;
}

export function PageHeaderProvider({ children }: PageHeaderProviderProps) {
	const store = useMemo(() => createPageHeaderStore(), []);
	return <PageHeaderContext.Provider value={store}>{children}</PageHeaderContext.Provider>;
}

/**
 * Sets the shell's top app bar / sticky page header title, back button and trailing action slot
 * from inside a page component without causing the `<AppShell>` content tree to re-render.
 */
export function usePageHeader(config: PageHeaderConfig): void {
	const store = useContext(PageHeaderContext);
	const ownerId = useId();
	const [path] = useLocation();

	useEffect(() => {
		store?.set(ownerId, path, config);
	});

	useEffect(() => {
		return () => {
			store?.clear(ownerId);
		};
	}, [store, ownerId]);
}

export function usePageHeaderSnapshot(path: string): PageHeaderConfig {
	const store = useContext(PageHeaderContext);
	const fallbackSubscribe = useMemo(() => () => () => {}, []);
	const fallbackGetSnapshot = useMemo(() => () => EMPTY_HEADER, []);

	const snapshot = useSyncExternalStore(
		store !== null ? store.subscribe : fallbackSubscribe,
		store !== null ? store.getSnapshot : fallbackGetSnapshot,
		fallbackGetSnapshot,
	);
	// The new route can receive focus before its page effect publishes the header.
	return snapshot.path === path ? snapshot : EMPTY_HEADER;
}

export function PageHeader(props: PageHeaderConfig): null {
	usePageHeader(props);
	return null;
}

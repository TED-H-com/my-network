import {
	createContext,
	type ReactNode,
	useContext,
	useEffect,
	useId,
	useMemo,
	useSyncExternalStore,
} from "react";

export type PageBackTarget = string | (() => void) | boolean;

export interface PageHeaderConfig {
	readonly title?: ReactNode | undefined;
	readonly back?: PageBackTarget | undefined;
	readonly actions?: ReactNode | undefined;
}

const EMPTY_HEADER: PageHeaderConfig = Object.freeze({});

interface PageHeaderStore {
	readonly subscribe: (listener: () => void) => () => void;
	readonly getSnapshot: () => PageHeaderConfig;
	readonly set: (ownerId: string, config: PageHeaderConfig) => void;
	readonly clear: (ownerId: string) => void;
}

function createPageHeaderStore(): PageHeaderStore {
	let currentOwner: string | null = null;
	let snapshot: PageHeaderConfig = EMPTY_HEADER;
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
		set(ownerId, config) {
			currentOwner = ownerId;
			if (
				snapshot.title === config.title &&
				snapshot.back === config.back &&
				snapshot.actions === config.actions
			) {
				return;
			}
			snapshot = { title: config.title, back: config.back, actions: config.actions };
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

	useEffect(() => {
		store?.set(ownerId, config);
	});

	useEffect(() => {
		return () => {
			store?.clear(ownerId);
		};
	}, [store, ownerId]);
}

export function usePageHeaderSnapshot(): PageHeaderConfig {
	const store = useContext(PageHeaderContext);
	const fallbackSubscribe = useMemo(() => () => () => {}, []);
	const fallbackGetSnapshot = useMemo(() => () => EMPTY_HEADER, []);

	return useSyncExternalStore(
		store !== null ? store.subscribe : fallbackSubscribe,
		store !== null ? store.getSnapshot : fallbackGetSnapshot,
		fallbackGetSnapshot,
	);
}

export function PageHeader(props: PageHeaderConfig): null {
	usePageHeader(props);
	return null;
}

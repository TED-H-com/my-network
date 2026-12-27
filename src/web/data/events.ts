import {
	isCancelledError,
	partialMatchKey,
	type Query,
	type QueryClient,
	useQueryClient,
} from "@tanstack/react-query";
import { useEffect } from "react";
import { type ServerEvent, serverEventSchema } from "../../shared/api.ts";
import { type QueryKeyRoot, queryKeys } from "./keys.ts";

// A person summary embeds both the organization headline and tags, including on
// members of an organization, linked cards, follow-ups and Review questions.
const personViews = [
	"people",
	"person",
	"self",
	"dashboard",
	"review",
	"cards",
	"card",
	"organization",
] as const;
const directory = [...personViews, "organizations", "tags"] as const;
export const overviewRoots = [...directory, "settings"] as const;

// Keep Google status under settings for local settings mutations. Progress alone
// changes just this subkey. Review decisions and renames also affect stopped contacts.
type RefreshKey = QueryKeyRoot | typeof queryKeys.googleStatus;
const withGoogle = [...directory, queryKeys.googleStatus] as const;

// Only active queries refetch. Card confirmations and review answers can create
// people, organizations and tags. A system event can also mean a backup restore.
const eventRoots = {
	card: directory,
	person: withGoogle,
	organization: [...personViews, "organizations"],
	tags: [...personViews, "tags"],
	review: withGoogle,
	system: [...overviewRoots, "duplicateScan"],
	google: [queryKeys.googleStatus],
	duplicateScan: [], // Progress is carried by the event itself.
	job: [],
} as const satisfies Record<ServerEvent["type"], readonly RefreshKey[]>;

export function keysToRefresh(event: ServerEvent): readonly RefreshKey[] {
	return eventRoots[event.type];
}

/** Parses one `data:` line of the event stream; anything unexpected is ignored, not thrown. */
export function parseServerEvent(data: string): ServerEvent | null {
	let value: unknown;
	try {
		value = JSON.parse(data);
	} catch {
		return null;
	}
	const parsed = serverEventSchema.safeParse(value);
	return parsed.success ? parsed.data : null;
}

const batches = new WeakMap<QueryClient, Set<RefreshKey>>();
const waiting = new WeakSet<Promise<unknown>>();

function touches(keys: Set<RefreshKey>, { queryKey }: Query): boolean {
	for (const key of keys) {
		if (typeof key === "string" ? queryKey[0] === key : partialMatchKey(queryKey, key)) return true;
	}
	return false;
}

function refresh(client: QueryClient, keys?: Set<RefreshKey>): void {
	const predicate = (query: Query) => !keys || touches(keys, query);
	// TanStack reuses a pending first read, then clears its invalidation on success.
	// Follow that specific read once, even when several windows touch it.
	for (const query of client.getQueryCache().findAll({ predicate, fetchStatus: "fetching" })) {
		const pending = query.promise;
		if (query.state.data !== undefined || !pending || waiting.has(pending)) continue;
		waiting.add(pending);
		const settled = () => {
			const next = batches.get(client);
			if (next && touches(next, query)) return;
			// Match by identity so a removed query can't refresh its replacement.
			void client.invalidateQueries({ predicate: (current) => current === query });
		};
		void pending.then(settled, (error) => {
			if (!isCancelledError(error)) settled();
		});
	}
	// This also marks inactive queries stale and cancels refetches with existing data.
	void client.invalidateQueries({ predicate });
}

export function refreshFor(client: QueryClient, event: ServerEvent): void {
	if (event.type === "duplicateScan") {
		// Avoid a status request for every batch. The active query polls for the worker's
		// final commit, and reconnecting reads the persisted counts.
		const { type: _, ...scan } = event;
		client.setQueryData(queryKeys.duplicateScan, scan);
	}
	const keys = keysToRefresh(event);
	if (!keys.length) return;
	let batch = batches.get(client);
	if (!batch) {
		batch = new Set();
		batches.set(client, batch);
		// A fixed window folds bulk writes together without starving sustained progress.
		// Each window ends with a read, including the last partial burst.
		setTimeout(() => {
			if (batches.get(client) !== batch) return;
			batches.delete(client);
			refresh(client, batch);
		}, 200);
	}
	for (const key of keys) batch.add(key);
}

/** The stream names each event after its type (`event: card`); `job` is for the server itself. */
export const LISTENED_EVENT_TYPES = [
	"google",
	"card",
	"person",
	"organization",
	"tags",
	"review",
	"duplicateScan",
	"system",
] as const satisfies readonly ServerEvent["type"][];

const streamed = new WeakSet<QueryClient>();

// Activity can replace the stream while preserving the owner's fresh cache.
export function streamOpenHandler(client: QueryClient): () => void {
	let reconnect = streamed.has(client);
	streamed.add(client);
	return () => {
		if (reconnect) {
			batches.delete(client);
			refresh(client);
		}
		reconnect = true;
	};
}

/**
 * Listens to `GET /api/events` while the owner is signed in and refreshes what the event touched.
 * The browser reconnects by itself after a dropped connection; events sent meanwhile are lost, so
 * every reconnection refreshes everything on screen.
 */
export function useServerEvents(client: QueryClient): void {
	const auth = useQueryClient();
	useEffect(() => {
		if (typeof EventSource === "undefined") return;
		const source = new EventSource("/api/events");
		// Revoked sessions close the stream. A network interruption alone is not a sign-out.
		source.onerror = () => void auth.invalidateQueries({ queryKey: queryKeys.session });
		const onEvent = (message: MessageEvent<string>) => {
			const event = parseServerEvent(message.data);
			if (event !== null) refreshFor(client, event);
		};
		source.onopen = streamOpenHandler(client);
		source.onmessage = onEvent;
		for (const type of LISTENED_EVENT_TYPES) source.addEventListener(type, onEvent);
		return () => source.close();
	}, [auth, client]);
}

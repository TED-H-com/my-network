import { type QueryClient, useQueryClient } from "@tanstack/react-query";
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

// Only active queries refetch. Card confirmations and review answers can create
// people, organizations and tags. A system event can also mean a backup restore.
const eventRoots = {
	card: directory,
	person: directory,
	organization: [...personViews, "organizations"],
	tags: [...personViews, "tags"],
	review: directory,
	system: [...overviewRoots, "duplicateScan"],
	google: ["settings"],
	duplicateScan: [], // Progress is carried by the event itself.
	job: [],
} as const satisfies Record<ServerEvent["type"], readonly QueryKeyRoot[]>;

export function keysToRefresh(event: ServerEvent): readonly QueryKeyRoot[] {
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

export function refreshFor(client: QueryClient, event: ServerEvent): void {
	if (event.type === "review" || event.type === "person") {
		// A review answer can stop or resume sending. A rename or merge changes the list.
		void client.invalidateQueries({ queryKey: queryKeys.googleStatus });
	}
	if (event.type === "duplicateScan") {
		// Avoid a status request for every batch. The active query polls for the worker's
		// final commit, and reconnecting reads the persisted counts.
		const { type: _, ...scan } = event;
		client.setQueryData(queryKeys.duplicateScan, scan);
	}
	for (const root of keysToRefresh(event)) {
		void client.invalidateQueries({ queryKey: [root] });
	}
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
		let opened = false;
		// Revoked sessions close the stream. A network interruption alone is not a sign-out.
		source.onerror = () => void auth.invalidateQueries({ queryKey: queryKeys.session });
		const onEvent = (message: MessageEvent<string>) => {
			const event = parseServerEvent(message.data);
			if (event !== null) refreshFor(client, event);
		};
		source.onopen = () => {
			if (opened) void client.invalidateQueries();
			opened = true;
		};
		source.onmessage = onEvent;
		for (const type of LISTENED_EVENT_TYPES) source.addEventListener(type, onEvent);
		return () => source.close();
	}, [auth, client]);
}

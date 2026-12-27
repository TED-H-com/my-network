import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { type ServerEvent, serverEventSchema } from "../../shared/api.ts";
import { type QueryKeyRoot, queryKeys } from "./keys.ts";

/**
 * Which cached queries an event makes stale. Only the queries a screen is showing refetch, so
 * erring on the broad side costs a request, while missing a key would leave a screen out of date.
 */
export function keysToRefresh(event: ServerEvent): readonly QueryKeyRoot[] {
	switch (event.type) {
		case "card":
			// Reading or confirming a card can create or change people, organisations and questions.
			return [
				"cards",
				"card",
				"dashboard",
				"review",
				"people",
				"person",
				"self",
				"organizations",
				"organization",
			];
		case "person":
			return [
				"cards",
				"card",
				"people",
				"person",
				"self",
				"organizations",
				"organization",
				"tags",
				"dashboard",
				"review",
			];
		case "organization":
			return ["organizations", "organization", "people", "person", "self", "dashboard"];
		case "tags":
			return ["tags", "people", "person", "self", "dashboard", "review"];
		case "review":
			return ["review", "dashboard", "people", "person", "cards", "card", "tags"];
		case "system":
			return ["settings", "dashboard", "cards", "card", "people", "person"];
		case "google":
			return ["settings"];
		case "duplicateScan":
		case "job":
			return [];
	}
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

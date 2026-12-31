import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { createContext, type ReactNode, useContext, useEffect, useState } from "react";
import { navigate } from "wouter/use-browser-location";
import { cardDetailSchema } from "../../shared/api.ts";
import { isId } from "../../shared/ids.ts";
import { organizationDetailSchema, personDetailSchema } from "../../shared/model.ts";
import { requestResponse } from "../data/client.ts";
import { queryKeys } from "../data/keys.ts";
import {
	buildPlace,
	createPlaceWriter,
	forgetPlace,
	isList,
	needNextPage,
	ordinaryLaunch,
	type Place,
	readPlace,
	resumeEnabled,
} from "../data/place.ts";

export function initialLaunch() {
	const [entry] = performance.getEntriesByType("navigation") as PerformanceNavigationTiming[];
	return { eligible: ordinaryLaunch(new URL(location.href), entry?.redirectCount ?? 0) };
}

// Use the detail page's GET and populate its normal owner cache before changing the URL.
async function confirmRecord(path: string, client: QueryClient, signal: AbortSignal) {
	const [base = ""] = path.split("?");
	const [, kind, id] = base.split("/");
	if (!id) return true;
	try {
		const response = await requestResponse(`/api${base}`, { signal });
		if (response.status !== 200) return false;
		const data: unknown = await response.json();
		if (signal.aborted) return false;
		if (kind === "cards") client.setQueryData(queryKeys.card(id), cardDetailSchema.parse(data));
		else if (kind === "people")
			client.setQueryData(queryKeys.person(id), personDetailSchema.parse(data));
		else client.setQueryData(queryKeys.organization(id), organizationDetailSchema.parse(data));
		return true;
	} catch {
		return false;
	}
}

function viewport() {
	const headers = document.querySelectorAll("header[data-app-chrome]");
	const header = Math.max(0, ...Array.from(headers, (el) => el.getBoundingClientRect().bottom));
	const footer = document.querySelector("nav[data-app-chrome]")?.getBoundingClientRect().top;
	const pane = document.querySelector<HTMLElement>("[data-place-pane]");
	const scroller = pane && getComputedStyle(pane).overflowY === "auto" ? pane : null;
	const bounds = scroller?.getBoundingClientRect();
	return {
		scroller,
		top: Math.max(header, bounds?.top ?? 0),
		bottom: Math.min(footer || innerHeight, bounds?.bottom ?? innerHeight),
	};
}

function firstVisible() {
	const { top, bottom } = viewport();
	// Rows are in visual order, with equal tops in a grid. Find the first qualifying
	// row without forcing a layout read on every preceding card on each scroll.
	const rows = document.querySelectorAll<HTMLElement>("main [data-place-id]");
	let low = 0;
	let high = rows.length;
	while (low < high) {
		const middle = Math.floor((low + high) / 2);
		const row = rows[middle];
		if (row && row.getBoundingClientRect().top < top) low = middle + 1;
		else high = middle;
	}
	const row = rows[low];
	if (!row || row.getBoundingClientRect().top >= bottom) return;
	const id = row.dataset.placeId;
	return id && isId(id) ? id : undefined;
}

interface ListQuery {
	isFetching: boolean;
	isPending: boolean;
	isError: boolean;
	hasNextPage?: boolean;
	fetchNextPage?: () => unknown;
}

export interface Position {
	target?: Place | undefined;
	extended?: HTMLElement | undefined;
	measure?: (() => void) | undefined;
}

export function updateList(position: Position, query: ListQuery, pages: number) {
	const target = position.target;
	if (!target?.anchor) {
		// Short lists can finish loading without changing the height of main.
		position.measure?.();
		return;
	}
	if (target.path !== location.pathname + location.search) return;
	if (query.isFetching || query.isPending) return;
	const row = document.querySelector<HTMLElement>(`main [data-place-id="${target.anchor}"]`);
	if (!row && !query.isError && needNextPage(pages, !!query.hasNextPage)) {
		void query.fetchNextPage?.();
		return;
	}
	position.target = undefined;
	const { scroller, top } = viewport();
	const area = scroller ?? window;
	if (row) {
		// The saved row can be near the end of a page. Supply just enough scroll
		// range to align it without fetching an extra page or leaving permanent padding.
		const y = row.getBoundingClientRect().top;
		const list = row.closest<HTMLElement>(scroller ? "ul" : "main");
		if (list) {
			const bounds = list.getBoundingClientRect();
			const needed = Math.ceil(y - bounds.top + innerHeight - top);
			if (needed > bounds.height) {
				list.style.minHeight = `${needed}px`;
				position.extended = list;
			}
		}
		area.scrollBy(0, Math.floor(y - top));
	} else area.scrollTo(0, 0);
	position.measure?.();
}

const PositionContext = createContext<Position | null>(null);

/** Wait for the route's own query and rows, including a lazy module, before measuring. */
export function useListPlace(query: ListQuery, pages = 1) {
	const position = useContext(PositionContext);
	useEffect(() => {
		if (position) updateList(position, query, pages);
	}, [position, query, pages]);
}

function onHide(hide: () => void) {
	const visibility = () => {
		if (document.visibilityState === "hidden") hide();
	};
	document.addEventListener("visibilitychange", visibility);
	window.addEventListener("pagehide", hide);
	return () => {
		document.removeEventListener("visibilitychange", visibility);
		window.removeEventListener("pagehide", hide);
	};
}

export function track(
	place: Place,
	position: Position,
	writer: ReturnType<typeof createPlaceWriter>,
) {
	const list = isList(place.path);
	let previous: string | undefined;
	let recorded = false;
	const measure = (force = false) => {
		if (position.target) return;
		const anchor = list ? firstVisible() : undefined;
		if (!force && recorded && anchor === previous) return;
		previous = anchor;
		recorded = true;
		writer.queue({ ...place, savedAt: Date.now(), anchor });
	};
	const changed = () => measure();
	const hide = () => {
		measure(true);
		writer.flush();
	};
	const removeHide = onHide(hide);
	position.measure = changed;
	changed();
	const observer = new ResizeObserver(changed);
	const main = document.querySelector("main");
	if (main && list) observer.observe(main);
	if (list) document.addEventListener("scroll", changed, true);

	return () => {
		position.measure = undefined;
		position.extended?.style.removeProperty("min-height");
		position.extended = undefined;
		observer.disconnect();
		document.removeEventListener("scroll", changed, true);
		removeHide();
	};
}

/** Return true when this route should be recorded. Do not overwrite a rejected
 * record with the transient dashboard or navigate over a later user decision. */
export async function enterScreen(
	launch: ReturnType<typeof initialLaunch>,
	path: string,
	search: string,
	position: Position,
	client: QueryClient,
	signal: AbortSignal,
) {
	const restore = launch.eligible;
	launch.eligible = false;
	if (!resumeEnabled()) return false;

	if (restore && path + search === "/") {
		const saved = readPlace();
		if (saved === undefined) return false;
		if (saved && saved.path !== "/") {
			const valid = await confirmRecord(saved.path, client, signal);
			if (
				signal.aborted ||
				!resumeEnabled() ||
				location.pathname + location.search + location.hash !== "/"
			)
				return false;
			if (!valid) {
				forgetPlace();
				return false;
			}
			if (saved.anchor) position.target = saved;
			navigate(saved.path, { replace: true });
			return false;
		}
	}
	if (position.target?.path !== path + search) position.target = undefined;
	return true;
}

/** Mounted inside the authenticated Activity only. The launch flag outlives the owner cache. */
export function ResumePlace({
	launch,
	path,
	search,
	children,
}: {
	launch: ReturnType<typeof initialLaunch>;
	path: string;
	search: string;
	children: ReactNode;
}) {
	const client = useQueryClient();
	const [writer] = useState(createPlaceWriter);
	const [position] = useState<Position>({});
	useEffect(() => writer.cancel, [writer]);
	useEffect(() => {
		const controller = new AbortController();
		const { signal } = controller;
		let stop: (() => void) | undefined;
		async function start() {
			// Let StrictMode disconnect a provisional mount before consuming the launch.
			if (signal.aborted) return;
			if (!(await enterScreen(launch, path, search, position, client, signal)) || signal.aborted)
				return;
			const place = buildPlace(path, search);
			if (place) stop = track(place, position, writer);
			else {
				// Clean up an expired place even if this launch went straight to Settings.
				readPlace();
				stop = onHide(writer.flush);
			}
		}
		queueMicrotask(() => void start());
		return () => {
			controller.abort();
			stop?.();
		};
	}, [client, launch, path, search, position, writer]);
	return <PositionContext.Provider value={position}>{children}</PositionContext.Provider>;
}

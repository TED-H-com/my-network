import { z } from "zod";
import {
	CARD_FILTERS,
	organizationsQuerySchema,
	peopleQueryParams,
	peopleQuerySchema,
	reviewQuerySchema,
} from "../../shared/api.ts";
import { isId } from "../../shared/ids.ts";

const preference = "my-network.resume";
const lastPlace = "my-network.last-place";
const day = 24 * 60 * 60 * 1000;
const lists = ["/cards", "/people", "/organizations", "/tags", "/review"];

export function isList(path: string) {
	return lists.includes(path.split("?")[0] ?? "");
}

const placeSchema = z.strictObject({
	v: z.literal(1),
	savedAt: z.int().nonnegative(),
	path: z.string(),
	anchor: z.string().refine(isId).optional(),
});
export type Place = z.infer<typeof placeSchema>;

export function resumeEnabled(): boolean | null {
	try {
		const raw = localStorage.getItem(preference);
		if (!raw) return false;
		try {
			return JSON.parse(raw)?.enabled === true;
		} catch {
			return false;
		}
	} catch {
		return null;
	}
}

export function forgetPlace() {
	try {
		localStorage.removeItem(lastPlace);
	} catch {
		// Storage can be denied even after a successful read.
	}
}

export function setResume(enabled: boolean) {
	try {
		if (enabled) localStorage.setItem(preference, '{"enabled":true}');
		else {
			localStorage.removeItem(preference);
			forgetPlace();
		}
		return enabled;
	} catch {
		return null;
	}
}

export function organizationFilters(search: string) {
	const params = new URLSearchParams(search);
	const { kind, sort } = organizationsQuerySchema.shape;
	return {
		kind: kind.safeParse(params.get("kind")).data,
		sort: sort.safeParse(params.get("sort")).data ?? "people",
	};
}

export function organizationParams({ kind, sort }: ReturnType<typeof organizationFilters>) {
	const params = new URLSearchParams();
	if (kind) params.set("kind", kind);
	if (sort !== "people") params.set("sort", sort);
	return params;
}

function filters(base: string, search: string) {
	const params = new URLSearchParams(search);
	const kept = new URLSearchParams();
	if (base === "/people") {
		const query = peopleQuerySchema.safeParse(Object.fromEntries(params)).data;
		if (query)
			return peopleQueryParams({
				sort: query.sort,
				status: query.status,
				self: query.self,
				face: query.face,
				followup: query.followup,
				orgKinds: query.orgKinds,
				tagIds: query.tagIds.filter(isId),
				organizationId:
					query.organizationId && isId(query.organizationId) ? query.organizationId : undefined,
			});
	}
	if (base === "/cards") {
		// Keep the wall's status filter, never its search text.
		const status = CARD_FILTERS.find((value) => value === params.get("status"));
		if (status) kept.set("status", status);
	}
	if (base === "/organizations") return organizationParams(organizationFilters(search));
	if (base === "/review") {
		const kind = reviewQuerySchema.shape.kind.safeParse(params.get("kind")).data;
		if (kind) kept.set("kind", kind);
	}
	// Tags and Review also accept one-off highlight links. The anchor replaces those.
	return kept;
}

/** Rebuild from known fields. Never copy a query string, cursor, date or search term. */
export function buildPlace(path: string, search = "", anchor?: string): Place | undefined {
	const list = lists.includes(path);
	const record = /^\/(cards|people|organizations)\/([^/]+)$/.exec(path);
	if (path !== "/" && !list && !isId(record?.[2] ?? "")) return;
	const base = record && record[1] !== "organizations" ? `/${record[1]}` : path;
	const query = filters(base, search);
	return {
		v: 1,
		savedAt: Date.now(),
		path: query.size ? `${path}?${query}` : path,
		...(list && anchor && isId(anchor) ? { anchor } : {}),
	};
}

/** Null means a fresh browser. After rejecting bad data, leave the slot empty. */
export function readPlace(): Place | null | undefined {
	if (!resumeEnabled()) return;
	try {
		const raw = localStorage.getItem(lastPlace);
		if (raw === null) return null;
		const place = placeSchema.parse(JSON.parse(raw));
		const age = Date.now() - place.savedAt;
		const split = place.path.indexOf("?");
		const path = split < 0 ? place.path : place.path.slice(0, split);
		const rebuilt = buildPlace(path, place.path.slice(path.length), place.anchor);
		if (age >= 0 && age <= day && rebuilt?.path === place.path && rebuilt.anchor === place.anchor)
			return place;
	} catch {
		// Corrupt data and blocked storage both fall back to the ordinary launch.
	}
	forgetPlace();
	return;
}

export function savePlace(place: Place) {
	if (!resumeEnabled()) return;
	try {
		localStorage.setItem(lastPlace, JSON.stringify(place));
	} catch {
		// A full or blocked store must never interrupt navigation.
	}
}

export function ordinaryLaunch(url: URL, redirects: number) {
	return redirects === 0 && url.href === `${url.origin}/`;
}

export function needNextPage(pages: number, hasNext: boolean) {
	return pages < 10 && hasNext;
}

// Coalesce a burst of route and scroll changes into a single trailing write. A refused
// route leaves any pending eligible place intact. A hidden document flushes immediately.
export function createPlaceWriter() {
	let last = -Infinity;
	let pending: Place | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	function flush() {
		clearTimeout(timer);
		timer = undefined;
		if (!pending) return;
		last = Date.now();
		savePlace(pending);
		pending = undefined;
	}
	return {
		queue(place: Place) {
			pending = place;
			const delay = last + 1000 - Date.now();
			if (delay <= 0) flush();
			else timer ??= setTimeout(flush, delay);
		},
		flush,
		cancel() {
			clearTimeout(timer);
			timer = undefined;
			pending = undefined;
		},
	};
}

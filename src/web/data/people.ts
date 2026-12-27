import { z } from "zod";
import * as api from "../../shared/api.ts";
import { type PersonSave, personSaveSchema } from "../../shared/edit.ts";
import { organizationDetailSchema, personDetailSchema } from "../../shared/model.ts";
import { errorFromResponse, jsonBody, queryString, request, requestNoContent } from "./client.ts";

const personPath = (id: string) => `/api/people/${encodeURIComponent(id)}`;
const rolePath = (id: string, role: string) =>
	`${personPath(id)}/identities/${encodeURIComponent(role)}`;

export function peopleUrl(query: Partial<api.PeopleQuery>, id?: string) {
	const params = api.peopleQueryParams(query).toString();
	return (id ? `/people/${encodeURIComponent(id)}` : "/people") + (params ? `?${params}` : "");
}

export const peopleApi = {
	list: (query: Partial<api.PeopleQuery>) =>
		request(`/api${peopleUrl(api.peopleQuerySchema.parse(query))}`, api.personListSchema),
	person: (id: string) => request(personPath(id), personDetailSchema),
	self: () => request("/api/self", api.selfSchema),
	selfCards: () => request("/api/self/cards", api.selfCardsSchema),
	dashboard: () => request("/api/dashboard", api.dashboardSchema),
	settings: () => request("/api/settings", api.settingsSchema),
	ask: (question: string, limit: number) =>
		request(
			"/api/search/ask",
			api.askResultSchema,
			jsonBody("POST", api.askRequestSchema.parse({ question, limit })),
		),
	organizations: (q: string, cursor?: string) =>
		request(
			`/api/organizations${queryString(api.organizationsQuerySchema.parse({ q, cursor }))}`,
			api.organizationListSchema,
		),
	organization: (id: string) =>
		request(`/api/organizations/${encodeURIComponent(id)}`, organizationDetailSchema),
	tags: () => request("/api/tags", api.tagListSchema),
	tag: (personIds: string[], tag: api.TagSave, action: api.BulkTag["action"]) =>
		request(
			"/api/tags/bulk",
			api.bulkTagResultSchema,
			jsonBody("POST", api.bulkTagSchema.parse({ personIds, tag, action })),
		),
	suggest: (id: string) =>
		request(`${personPath(id)}/tag-suggestions`, api.tagSuggestionOutcomeSchema, {
			method: "POST",
		}),
	queue: (personIds: string[]) =>
		request(
			"/api/tags/suggestions",
			api.tagSuggestQueuedSchema,
			jsonBody("POST", api.tagSuggestRequestSchema.parse({ personIds })),
		),
	save: (id: string | null, body: PersonSave) =>
		request(
			id === null ? "/api/people" : personPath(id),
			personDetailSchema,
			jsonBody(id === null ? "POST" : "PUT", personSaveSchema.parse(body)),
		),
	action: (id: string, action: "contacted" | "archive" | "restore") =>
		request(
			`${personPath(id)}/${action}`,
			personDetailSchema,
			action === "contacted"
				? jsonBody("POST", api.contactedSchema.parse({ date: null }))
				: { method: "POST" },
		),
	remove: (id: string, deleteCards: boolean) =>
		requestNoContent(
			personPath(id),
			jsonBody("DELETE", api.deletePersonSchema.parse({ deleteCards })),
		),
	mergeRoles: (id: string, keptId: string, mergedId: string, baseUpdatedAt: string) =>
		request(
			`${rolePath(id, keptId)}/merge`,
			api.roleMergeResultSchema,
			jsonBody("POST", api.roleMergeSchema.parse({ mergedId, baseUpdatedAt })),
		),
	undoMergeRoles: (id: string, mergedId: string, baseUpdatedAt: string, mergeId: string) =>
		request(
			`${rolePath(id, mergedId)}/unmerge`,
			api.roleMergeResultSchema,
			jsonBody("POST", api.roleUndoSchema.parse({ baseUpdatedAt, mergeId })),
		),
	merge: (id: string, mergedId: string) =>
		request(
			`${personPath(id)}/merge`,
			api.mergeResultSchema,
			jsonBody("POST", api.mergeRequestSchema.parse({ mergedId })),
		),
	unmerge: ({ mergedId, mergeId }: { mergedId: string; mergeId: string }) =>
		request(
			`${personPath(mergedId)}/unmerge`,
			api.mergeResultSchema,
			jsonBody("POST", { mergeId }),
		),
	photo: (id: string, photo: File) => {
		const body = new FormData();
		body.append("photo", api.photoUploadSchema.parse({ photo }).photo);
		return request(`${personPath(id)}/photos`, api.photoResultSchema, { method: "POST", body });
	},
	deletePhoto: (id: string) =>
		requestNoContent(`/api/photos/${encodeURIComponent(id)}`, { method: "DELETE" }),
	avatar: (id: string, faceId: string | null) =>
		requestNoContent(
			`${personPath(id)}/avatar`,
			jsonBody("PUT", api.avatarSetSchema.parse({ faceId })),
		),
	unassign: (id: string, rejectPersonId: string) =>
		request(
			`/api/faces/${encodeURIComponent(id)}/unassign`,
			api.faceSuggestionSchema,
			jsonBody("POST", api.faceUnassignSchema.parse({ rejectPersonId })),
		),
	decide: (id: string, personId: string, action: "assign" | "reject") =>
		requestNoContent(
			`/api/faces/${encodeURIComponent(id)}/${action}`,
			jsonBody(
				"POST",
				action === "assign"
					? api.faceAssignSchema.parse({ personId })
					: api.faceRejectSchema.parse({ personIds: [personId] }),
			),
		),
	vcard: (id: string, role?: string) => `${role ? rolePath(id, role) : personPath(id)}/contact.vcf`,
};

export const exportFiles = ["contacts.vcf", "contacts.csv", "contacts.json", "google.csv"] as const;

async function fileResponse(path: string, init: RequestInit) {
	const response = await fetch(path, { credentials: "same-origin", ...init });
	if (!response.ok)
		throw errorFromResponse(
			response.status,
			await response.json().catch(() => null),
			response.headers,
		);
	return response;
}

export async function exportSelected(file: (typeof exportFiles)[number], ids: string[]) {
	const body = api.exportQuerySchema.pick({ ids: true }).required().parse({ ids });
	const response = await fileResponse(`/api/export/${file}`, jsonBody("POST", body));
	const url = URL.createObjectURL(await response.blob());
	const link = document.createElement("a");
	link.href = url;
	link.download =
		response.headers.get("Content-Disposition")?.match(/filename="?([\w.-]+)/i)?.[1] ?? file;
	try {
		link.click();
	} finally {
		setTimeout(() => URL.revokeObjectURL(url), 30000);
	}
}

export function digitalUrls(
	id: string,
	role: string,
	options: api.CardSvgQuery,
	dpi: number,
	paper: api.ScanSheetQuery["paper"],
	cropMarks: boolean,
) {
	const base = rolePath(id, role);
	const svg = api.cardSvgQuerySchema.parse(options);
	return {
		svg: `${base}/card.svg${queryString(svg)}`,
		png: `${base}/card.png${queryString(api.cardPngQuerySchema.parse({ ...svg, dpi }))}`,
		sheet: `${base}/card-sheet.pdf${queryString({ ...svg, paper, cropMarks })}`,
	};
}

export async function cardWarnings(url: string, signal: AbortSignal) {
	const response = await fileResponse(url, { method: "HEAD", signal });
	const qr = response.headers.get("X-Card-Qr");
	const overflow = response.headers.get("X-Card-Overflow");
	return {
		shortened: overflow ? z.array(z.string()).parse(JSON.parse(decodeURIComponent(overflow))) : [],
		omitted: qr?.startsWith("reduced:") ? qr.slice(8).split(",") : [],
		noQr: qr === "none",
	};
}

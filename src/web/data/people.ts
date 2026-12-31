import * as api from "../../shared/api.ts";
import { type PersonSave, personSaveSchema } from "../../shared/edit.ts";
import { organizationDetailSchema, personDetailSchema } from "../../shared/model.ts";
import {
	cardOverflow,
	jsonBody,
	queryString,
	request,
	requestNoContent,
	requestResponse,
} from "./client.ts";

const personPath = (id: string) => `/api/people/${encodeURIComponent(id)}`;
const rolePath = (id: string, role: string) =>
	`${personPath(id)}/identities/${encodeURIComponent(role)}`;

export function peopleUrl(query: Partial<api.PeopleQuery>, id?: string) {
	const params = api.peopleQueryParams(query).toString();
	return (id ? `/people/${encodeURIComponent(id)}` : "/people") + (params ? `?${params}` : "");
}

const signaturePath = "/api/settings/followup-signatures";

export const peopleApi = {
	list: (query: Partial<api.PeopleQuery>) =>
		request(`/api${peopleUrl(api.peopleQuerySchema.parse(query))}`, api.personListSchema),
	person: (id: string) => request(personPath(id), personDetailSchema),
	wording: ({
		draft,
		destination,
	}: {
		draft: api.WordingRequest;
		destination: api.ReadDestination;
	}) => {
		const init = jsonBody("POST", draft);
		const headers = new Headers(init.headers);
		headers.set("X-AI-Destination", api.wordingDestination(destination));
		return request("/api/followup/wording", api.wordingSchema, { ...init, headers });
	},
	signatures: () => request(signaturePath, api.followupSignaturesSchema),
	updateSignatures: (text: string | null) =>
		request(
			signaturePath,
			api.followupSignaturesSchema,
			text === null ? { method: "DELETE" } : { ...jsonBody("POST", { text }), keepalive: true },
		),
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
		request(
			personPath(id),
			api.deletePersonResultSchema,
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

export async function exportSelected(
	file: (typeof exportFiles)[number],
	ids: string[],
	{ status, self }: Pick<api.PeopleQuery, "status" | "self">,
) {
	const body = api.exportBodySchema
		.pick({ ids: true, status: true, self: true })
		.required()
		.parse({ ids, status, self });
	const response = await requestResponse(`/api/export/${file}`, jsonBody("POST", body));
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
	const leftOut = Number(response.headers.get("X-Export-Left-Out"));
	return Number.isInteger(leftOut) && leftOut > 0 && leftOut <= ids.length ? leftOut : 0;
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
	const qr = queryString(api.qrSvgQuerySchema.parse(svg));
	return {
		qrSvg: `${base}/qr.svg${qr}`,
		qrPng: `${base}/qr.png${qr}`,
		svg: `${base}/card.svg${queryString(svg)}`,
		png: `${base}/card.png${queryString(api.cardPngQuerySchema.parse({ ...svg, dpi }))}`,
		sheet: `${base}/card-sheet.pdf${queryString({ ...svg, paper, cropMarks })}`,
	};
}

export async function roleVCard(id: string, role: string, signal: AbortSignal) {
	const response = await requestResponse(peopleApi.vcard(id, role), { signal });
	return response.text();
}

export async function cardWarnings(url: string, signal: AbortSignal) {
	const response = await requestResponse(url, { method: "HEAD", signal });
	const qr = response.headers.get("X-Card-Qr");
	return {
		shortened: cardOverflow(response),
		omitted: qr?.startsWith("reduced:") ? qr.slice(8).split(",") : [],
		noQr: qr === "none",
	};
}

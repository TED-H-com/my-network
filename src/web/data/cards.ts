import {
	type CardImageAdjust,
	type CardsQuery,
	cardDetachResultSchema,
	cardDetailSchema,
	cardFacesSchema,
	cardListSchema,
	cardNeighboursSchema,
	comparisonQueuedSchema,
	dashboardSchema,
	personListSchema,
	type ReadDestination,
	readingComparisonSchema,
	readWaitingResultSchema,
	selfSchema,
	settingsSchema,
} from "../../shared/api.ts";
import {
	type ConfirmRequest,
	confirmPreviewSchema,
	confirmResultSchema,
	type PreviewRequest,
	type Relationship,
} from "../../shared/confirm.ts";
import type { CardDraft } from "../../shared/extraction.ts";
import { personDetailSchema } from "../../shared/model.ts";
import type { CardSide } from "../../shared/vocab.ts";
import { jsonBody, queryString, request, requestNoContent } from "./client.ts";

const path = (id: string) => `/api/cards/${encodeURIComponent(id)}`;
const detail = (id: string, suffix = "", init?: RequestInit) =>
	request(path(id) + suffix, cardDetailSchema, init);

const comparisons = "/api/cards/readings/compare";

export const cardsApi = {
	compare: (cardIds: string[]) =>
		request(comparisons, comparisonQueuedSchema, jsonBody("POST", { cardIds })),
	comparison: (id: string) =>
		request(`${comparisons}/${encodeURIComponent(id)}`, readingComparisonSchema),
	list: (status: CardsQuery["status"], cursor: string | null, q = "") =>
		request(`/api/cards${queryString({ status, cursor, q })}`, cardListSchema),
	dashboard: () => request("/api/dashboard", dashboardSchema),
	settings: () => request("/api/settings", settingsSchema),
	readWaiting: (includeFailed: boolean) =>
		request(
			"/api/cards/read-waiting",
			readWaitingResultSchema,
			jsonBody("POST", { includeFailed }),
		),
	get: (id: string) => detail(id),
	neighbours: (id: string, status: CardsQuery["status"], q = "") =>
		request(`${path(id)}/neighbours${queryString({ status, q })}`, cardNeighboursSchema),
	save: (id: string, draft: CardDraft, base: CardDraft) =>
		detail(id, "/draft", jsonBody("PUT", { draft, base })),
	reset: (id: string, cardBase: string, to?: "reading") =>
		detail(id, `/draft${queryString({ to, cardBase })}`, { method: "DELETE" }),
	relationship: (id: string, value: Relationship, base: Relationship) =>
		detail(id, "/relationship", jsonBody("PUT", { ...value, base })),
	reprocess: (id: string, replaceDraft: boolean, destination?: ReadDestination, base?: CardDraft) =>
		detail(id, "/reprocess", jsonBody("POST", { replaceDraft, destination, base })),
	replace(id: string, side: CardSide, image: File) {
		const body = new FormData();
		body.append("image", image);
		return detail(id, `/sides/${side}`, { method: "PUT", body });
	},
	removeBack: (id: string) => detail(id, "/sides/back", { method: "DELETE" }),
	adjust: (id: string, side: CardSide, adjust: CardImageAdjust) =>
		detail(id, `/sides/${side}/adjust`, jsonBody("POST", adjust)),
	undoAdjust: (id: string, side: CardSide, change: string) =>
		detail(id, `/sides/${side}/undo-adjust${queryString({ change })}`, { method: "POST" }),
	enhancedUrl: (id: string, side: CardSide, crop: string) =>
		`${path(id)}/sides/${side}/enhanced${queryString({ crop })}`,
	faces: (id: string) => request(`${path(id)}/faces`, cardFacesSchema),
	people: (q: string, cursor: string | null) =>
		request(`/api/people${queryString({ q, cursor })}`, personListSchema),
	person: (id: string) => request(`/api/people/${encodeURIComponent(id)}`, personDetailSchema),
	self: () => request("/api/self", selfSchema),
	preview: (id: string, input: PreviewRequest) =>
		request(`${path(id)}/preview`, confirmPreviewSchema, jsonBody("POST", input)),
	confirm: (id: string, input: ConfirmRequest & { cardBase: string }) =>
		request(`${path(id)}/confirm`, confirmResultSchema, jsonBody("POST", input)),
	detach: (id: string, removeAdded: boolean) =>
		request(`${path(id)}/detach`, cardDetachResultSchema, jsonBody("POST", { removeAdded })),
	archive: (id: string, restore: boolean) =>
		detail(id, restore ? "/restore" : "/archive", { method: "POST" }),
	delete: (id: string) => requestNoContent(path(id), { method: "DELETE" }),
};

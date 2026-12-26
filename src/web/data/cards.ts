import {
	type CardImageAdjust,
	type CardsQuery,
	cardDetachResultSchema,
	cardDetailSchema,
	cardFacesSchema,
	cardListSchema,
	cardSummarySchema,
	dashboardSchema,
	personListSchema,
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
import type { Upload } from "./uploads.ts";

const path = (id: string) => `/api/cards/${encodeURIComponent(id)}`;
const detail = (id: string, suffix = "", init?: RequestInit) =>
	request(path(id) + suffix, cardDetailSchema, init);

export const cardsApi = {
	list: (status: CardsQuery["status"], cursor: string | null) =>
		request(`/api/cards${queryString({ status, cursor })}`, cardListSchema),
	dashboard: () => request("/api/dashboard", dashboardSchema),
	settings: () => request("/api/settings", settingsSchema),
	readWaiting: (includeFailed: boolean) =>
		request(
			"/api/cards/read-waiting",
			readWaitingResultSchema,
			jsonBody("POST", { includeFailed }),
		),
	upload(item: Upload) {
		const body = new FormData();
		for (const key of ["front", "back", "portrait"] as const) {
			const image = item[key];
			if (image) body.append(key, image);
		}
		body.append("clientKey", item.clientKey);
		body.append("relationship", JSON.stringify(item.relationship));
		return request("/api/cards", cardSummarySchema, {
			method: "POST",
			body,
			signal: AbortSignal.timeout(120000),
		});
	},
	get: (id: string) => detail(id),
	save: (id: string, draft: CardDraft) => detail(id, "/draft", jsonBody("PUT", { draft })),
	reset: (id: string) => detail(id, "/draft", { method: "DELETE" }),
	relationship: (id: string, value: Relationship) =>
		detail(id, "/relationship", jsonBody("PUT", value)),
	reprocess: (id: string, replaceDraft: boolean) =>
		detail(id, "/reprocess", jsonBody("POST", { replaceDraft })),
	replace(id: string, side: CardSide, image: File) {
		const body = new FormData();
		body.append("image", image);
		return detail(id, `/sides/${side}`, { method: "PUT", body });
	},
	removeBack: (id: string) => detail(id, "/sides/back", { method: "DELETE" }),
	adjust: (id: string, side: CardSide, adjust: CardImageAdjust) =>
		detail(id, `/sides/${side}/adjust`, jsonBody("POST", adjust)),
	faces: (id: string) => request(`${path(id)}/faces`, cardFacesSchema),
	people: (q: string, cursor: string | null) =>
		request(`/api/people${queryString({ q, cursor })}`, personListSchema),
	person: (id: string) => request(`/api/people/${encodeURIComponent(id)}`, personDetailSchema),
	self: () => request("/api/self", selfSchema),
	preview: (id: string, input: PreviewRequest) =>
		request(`${path(id)}/preview`, confirmPreviewSchema, jsonBody("POST", input)),
	confirm: (id: string, input: ConfirmRequest) =>
		request(`${path(id)}/confirm`, confirmResultSchema, jsonBody("POST", input)),
	detach: (id: string, removeAdded: boolean) =>
		request(`${path(id)}/detach`, cardDetachResultSchema, jsonBody("POST", { removeAdded })),
	archive: (id: string, restore: boolean) =>
		detail(id, restore ? "/restore" : "/archive", { method: "POST" }),
	delete: (id: string) => requestNoContent(path(id), { method: "DELETE" }),
};

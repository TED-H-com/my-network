import * as api from "../../shared/line.ts";
import { jsonBody, request, requestNoContent } from "./client.ts";

const base = "/api/settings/line";
const menu = `${base}/rich-menu`;
const post = { method: "POST" };
const remove = { method: "DELETE" };

export const lineApi = {
	save: (input: api.LineInput) => request(base, api.lineViewSchema, jsonBody("PUT", input)),
	disconnect: (version: api.LineView["version"]) =>
		request(base, api.lineViewSchema, jsonBody("DELETE", { base: { version } })),
	check: () => request(`${base}/check`, api.lineCheckSchema, post),
	code: () => request(`${base}/link-code`, api.lineLinkCodeSchema, post),
	unlink: () => request(`${base}/link`, api.lineUnlinkSchema, remove),
	status: () => request(`${base}/webhook-status`, api.lineWebhookStatusSchema),
	create: (input: api.RichMenuInput) =>
		request(menu, api.richMenuCreateSchema, jsonBody("POST", input)),
	checkMenu: () => request(`${menu}/check`, api.richMenuCheckSchema, post),
	remove: () => request(menu, api.richMenuRemoveSchema, remove),
	pending: () => request(`${base}/liff-pending`, api.liffPendingSchema),
	linkLogin: (tag: string, signal: AbortSignal) =>
		requestNoContent(`${base}/liff-link`, { ...jsonBody("POST", { tag }), signal }),
	unlinkLogin: () => requestNoContent(`${base}/liff-link`, remove),
};

import {
	acceptResearchSchema,
	type ResearchSetting,
	researchAcceptedSchema,
	researchListSchema,
	researchPutSchema,
	researchQueuedSchema,
	researchSettingSchema,
} from "../../shared/research.ts";
import { jsonBody, request } from "./client.ts";
import { queryKeys } from "./keys.ts";

const path = (id: string) => `/api/cards/${encodeURIComponent(id)}/research`;
const consent = "/api/settings/research";
export const researchSettings = {
	queryKey: [...queryKeys.settings, "research"] as const,
	queryFn: async () => ({ research: await request(consent, researchSettingSchema) }),
};
export const researchApi = {
	save: (input: ResearchSetting & { base: ResearchSetting }) =>
		request(consent, researchSettingSchema, jsonBody("PUT", researchPutSchema.parse(input))),
	list: (cardId: string) => request(path(cardId), researchListSchema),
	queue: (cardId: string) => request(path(cardId), researchQueuedSchema, { method: "POST" }),
	accept: (cardId: string, id: string, findings: number[]) =>
		request(
			`${path(cardId)}/${encodeURIComponent(id)}/accept`,
			researchAcceptedSchema,
			jsonBody("POST", acceptResearchSchema.parse({ findings })),
		),
};

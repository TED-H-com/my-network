import { z } from "zod";
import { bilingualSchema } from "./bilingual.ts";
import { ROLE_LIMITS } from "./edit.ts";
import { entityId } from "./entity-id.ts";
import { parseUrl } from "./url.ts";

export const researchSettingSchema = z.strictObject({ enabled: z.boolean() });
export type ResearchSetting = z.infer<typeof researchSettingSchema>;
export const researchPutSchema = researchSettingSchema.extend({
	base: researchSettingSchema.nullable(),
});

const indexes = z.array(z.int().nonnegative().max(11)).min(1).max(12);
export const acceptResearchSchema = z.strictObject({ findings: indexes });
export const researchAcceptedSchema = z.object({ personId: entityId, accepted: indexes });
export const researchQueuedSchema = z.object({ jobId: entityId });

const sourceSchema = z.object({
	url: z
		.string()
		.max(2048)
		.refine((value) => {
			const url = parseUrl(value);
			return url?.protocol === "https:" && !url.username && !url.password;
		}),
	title: z.string().max(2048),
});
const findingSchema = z.object({
	text: z.string().min(1).max(1000),
	sources: z.array(sourceSchema).min(1).max(5),
});
export const researchVersionSchema = z.object({
	id: entityId,
	cardId: entityId,
	version: z.int().positive(),
	sameContact: z.boolean(),
	status: z.enum(["done", "empty", "failed"]),
	reason: z.string().nullable(),
	provider: z.enum(["anthropic", "openai"]),
	model: z.string(),
	query: z
		.object({
			name: bilingualSchema,
			organization: bilingualSchema,
			titles: z.array(bilingualSchema).max(ROLE_LIMITS.titles),
		})
		.nullable(),
	findings: z.array(findingSchema).max(12),
	createdAt: z.iso.datetime(),
	accepted: indexes.nullable(),
});
export type ResearchVersion = z.infer<typeof researchVersionSchema>;
export const researchListSchema = z.object({
	items: z.array(researchVersionSchema),
	running: z.literal(true).optional(),
});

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

export const researchLimits = {
	entries: 512,
	text: 65536,
	facts: 12,
	fact: 1000,
	sources: 5,
	url: 2048,
	title: 2048,
} as const;
export type ResearchLimit = keyof typeof researchLimits;
export const researchLimitSchema = z.enum(Object.keys(researchLimits) as ResearchLimit[]);
const indexes = z
	.array(
		z
			.int()
			.nonnegative()
			.max(researchLimits.facts - 1),
	)
	.min(1)
	.max(researchLimits.facts);
export const acceptResearchSchema = z.strictObject({ findings: indexes });
export const researchAcceptedSchema = z.object({ personId: entityId, accepted: indexes });
export const researchQueuedSchema = z.object({ jobId: entityId });

const sourceSchema = z.object({
	url: z
		.string()
		.max(researchLimits.url)
		.refine((value) => {
			const url = parseUrl(value);
			return url?.protocol === "https:" && !url.username && !url.password;
		}),
	title: z.string().max(researchLimits.title),
});
const findingSchema = z.object({
	text: z.string().min(1).max(researchLimits.fact),
	sources: z.array(sourceSchema).min(1).max(researchLimits.sources),
});
export const researchVersionSchema = z.object({
	id: entityId,
	cardId: entityId,
	version: z.int().positive(),
	sameContact: z.boolean(),
	status: z.enum(["done", "empty", "failed"]),
	reason: z.string().nullable(),
	limit: researchLimitSchema.optional(),
	provider: z.enum(["anthropic", "openai"]),
	model: z.string(),
	query: z
		.object({
			name: bilingualSchema,
			organization: bilingualSchema,
			titles: z.array(bilingualSchema).max(ROLE_LIMITS.titles),
		})
		.nullable(),
	findings: z.array(findingSchema).max(researchLimits.facts),
	createdAt: z.iso.datetime(),
	accepted: indexes.nullable(),
});
export type ResearchVersion = z.infer<typeof researchVersionSchema>;
export const researchListSchema = z.object({
	items: z.array(researchVersionSchema),
	running: z.literal(true).optional(),
});

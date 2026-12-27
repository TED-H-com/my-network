import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	contactedSchema,
	dashboardSchema,
	duplicateScanSchema,
	type Followup,
	faceSearchResultSchema,
	mergeResultSchema,
	type OrganizationSave,
	type OrganizationsQuery,
	organizationListSchema,
	organizationSaveSchema,
	organizationsQuerySchema,
	type ReviewQuery,
	readWaitingResultSchema,
	reviewQuerySchema,
	settingsSchema,
	type TagSave,
	tagListSchema,
	tagSaveSchema,
	tagSuggestClearedSchema,
	tagSuggestionStatusSchema,
} from "../../shared/api.ts";
import { type PersonSave, personSaveSchema } from "../../shared/edit.ts";
import { organizationDetailSchema, personDetailSchema, tagSchema } from "../../shared/model.ts";
import {
	type ReviewAnswer,
	reviewAnswerResultSchema,
	reviewAnswerSchema,
	reviewListSchema,
} from "../../shared/review-answer.ts";
import { jsonBody, queryString, request, requestNoContent } from "./client.ts";
import { type QueryKeyRoot, queryKeys } from "./keys.ts";
import { useSubmission } from "./submission.ts";

const organizations = "/api/organizations";
const duplicateScan = "/api/people/duplicates/scan";
const tags = "/api/tags";
const post = { method: "POST" };
const remove = { method: "DELETE" };
type OrgFilters = Partial<Pick<OrganizationsQuery, "q" | "sort" | "kind">>;

export const overviewApi = {
	dashboard: () => request("/api/dashboard", dashboardSchema),
	settings: () => request("/api/settings", settingsSchema),
	readWaiting: () =>
		request(
			"/api/cards/read-waiting",
			readWaitingResultSchema,
			jsonBody("POST", { includeFailed: true }),
		),
	person: (id: string) => request(`/api/people/${id}`, personDetailSchema),
	savePerson: (id: string, save: PersonSave) =>
		request(`/api/people/${id}`, personDetailSchema, jsonBody("PUT", personSaveSchema.parse(save))),
	contacted({ person, note }: Followup) {
		const date = person.nextFollowupDate;
		return request(
			`/api/people/${person.id}/contacted`,
			personDetailSchema,
			jsonBody(
				"POST",
				contactedSchema.parse({ date: null, followup: date ? { date, note } : null }),
			),
		);
	},
	duplicateScan: () => request(duplicateScan, duplicateScanSchema.nullable()),
	startDuplicateScan: () => request(duplicateScan, duplicateScanSchema, post),
	cancelDuplicateScan: (id: string) =>
		request(`${duplicateScan}/${encodeURIComponent(id)}/cancel`, duplicateScanSchema, post),
	review: (kind?: ReviewQuery["kind"], cursor?: string) =>
		request(
			`/api/review${queryString(reviewQuerySchema.parse({ kind, cursor, limit: 10 }))}`,
			reviewListSchema,
		),
	answer: (id: string, answer: ReviewAnswer) =>
		request(
			`/api/review/${id}/answer`,
			reviewAnswerResultSchema,
			jsonBody("POST", reviewAnswerSchema.parse(answer)),
		),
	unmergePerson: (id: string) => request(`/api/people/${id}/unmerge`, mergeResultSchema, post),
	findFaces(photo: File) {
		const body = new FormData();
		body.append("photo", photo);
		return request("/api/people/find-by-face", faceSearchResultSchema, { method: "POST", body });
	},
	organizations: (filters: OrgFilters, cursor?: string) =>
		request(
			organizations +
				queryString(organizationsQuerySchema.parse({ ...filters, cursor, limit: 20 })),
			organizationListSchema,
		),
	organization: (id: string) =>
		request(`${organizations}/${encodeURIComponent(id)}`, organizationDetailSchema),
	saveOrganization: (id: string | undefined, save: OrganizationSave) =>
		request(
			id ? `${organizations}/${id}` : organizations,
			organizationDetailSchema,
			jsonBody(id ? "PUT" : "POST", organizationSaveSchema.parse(save)),
		),
	deleteOrganization: (id: string) => requestNoContent(`${organizations}/${id}`, remove),
	mergeOrganization: (id: string, mergedId: string) =>
		request(`${organizations}/${id}/merge`, mergeResultSchema, jsonBody("POST", { mergedId })),
	unmergeOrganization: (id: string) =>
		request(`${organizations}/${encodeURIComponent(id)}/unmerge`, mergeResultSchema, post),
	tags: () => request(tags, tagListSchema),
	saveTag: (id: string | undefined, save: TagSave) =>
		request(
			id ? `${tags}/${id}` : tags,
			tagSchema,
			jsonBody(id ? "PUT" : "POST", tagSaveSchema.parse(save)),
		),
	deleteTag: (id: string) => requestNoContent(`${tags}/${id}`, remove),
	mergeTag: (id: string, mergedId: string) =>
		request(`${tags}/${id}/merge`, tagSchema, jsonBody("POST", { mergedId })),
	suggestions: () => request(`${tags}/suggestions`, tagSuggestionStatusSchema),
	clearFailed: () => request(`${tags}/suggestions/failed`, tagSuggestClearedSchema, remove),
};

export function useDashboard() {
	return useQuery({ queryKey: queryKeys.dashboard, queryFn: overviewApi.dashboard });
}
export function useSettings() {
	return useQuery({ queryKey: [...queryKeys.settings, "overview"], queryFn: overviewApi.settings });
}
export function usePerson(id: string) {
	return useQuery({ queryKey: queryKeys.person(id), queryFn: () => overviewApi.person(id) });
}
export function useOrganizations(filters: OrgFilters) {
	return useInfiniteQuery({
		queryKey: [...queryKeys.organizations, "overview", filters],
		initialPageParam: undefined as string | undefined,
		queryFn: ({ pageParam }) => overviewApi.organizations(filters, pageParam),
		getNextPageParam: (page) => page.nextCursor,
	});
}
export function useReview(kind: ReviewQuery["kind"]) {
	return useInfiniteQuery({
		queryKey: [...queryKeys.review, "overview", kind],
		initialPageParam: undefined as string | undefined,
		queryFn: ({ pageParam }) => overviewApi.review(kind, pageParam),
		getNextPageParam: (page) => page.nextCursor,
	});
}

// A merge can change every view of a person, including card and role summaries.
const affected: QueryKeyRoot[] = [
	"dashboard",
	"person",
	"people",
	"self",
	"card",
	"cards",
	"organization",
	"organizations",
	"review",
	"tags",
	"settings",
];
export function useChange<Input, Output>(
	mutationFn: (input: Input) => Promise<Output>,
	onSuccess?: (result: Output, input: Input) => void,
) {
	const client = useQueryClient();
	return useSubmission({
		mutationFn,
		...(onSuccess ? { onSuccess } : {}),
		onSettled: (_data, error) => {
			// A multi-step write may already have committed its first step.
			for (const root of affected)
				void client.invalidateQueries({ queryKey: [root], refetchType: error ? "none" : "active" });
		},
	});
}

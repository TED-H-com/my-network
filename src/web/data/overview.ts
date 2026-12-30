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
	type TagList,
	type TagSave,
	tagListSchema,
	tagSaveSchema,
	tagSuggestClearedSchema,
	tagSuggestionStatusSchema,
	tagUpdateSchema,
} from "../../shared/api.ts";
import { type PersonSave, personSaveSchema } from "../../shared/edit.ts";
import {
	organizationDetailSchema,
	personDetailSchema,
	type Tag,
	tagSchema,
} from "../../shared/model.ts";
import {
	type ReviewAnswer,
	reviewAnswerResultSchema,
	reviewAnswerSchema,
	reviewListSchema,
} from "../../shared/review-answer.ts";
import { ApiError, jsonBody, queryString, request, requestNoContent } from "./client.ts";
import { overviewRoots } from "./events.ts";
import { queryKeys } from "./keys.ts";
import { type FinishSave, useSaveCompletion } from "./saveCompletion.tsx";
import { useSubmission } from "./submission.ts";

const organizations = "/api/organizations";
const duplicateScan = "/api/people/duplicates/scan";
const tags = "/api/tags";
const post = { method: "POST" };
const remove = { method: "DELETE" };
type OrgFilters = Partial<Pick<OrganizationsQuery, "q" | "sort" | "kind" | "from">>;

export const overviewApi = {
	dashboard: () => request("/api/dashboard", dashboardSchema),
	settings: () => request("/api/settings", settingsSchema),
	readWaiting: () =>
		request(
			"/api/cards/read-waiting",
			readWaitingResultSchema,
			jsonBody("POST", { includeFailed: true }),
		),
	person: (id: string, signal: AbortSignal) =>
		request(`/api/people/${id}`, personDetailSchema, { signal }),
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
	unmergeOrganization: ({ id, mergeId }: { id: string; mergeId: string }) =>
		request(
			`${organizations}/${encodeURIComponent(id)}/unmerge`,
			mergeResultSchema,
			jsonBody("POST", { mergeId }),
		),
	tags: () => request(tags, tagListSchema),
	saveTag: (base: Tag | undefined, save: TagSave) =>
		base
			? request(
					`${tags}/${base.id}`,
					tagSchema,
					jsonBody("PUT", tagUpdateSchema.parse({ ...save, base })),
				)
			: request(tags, tagSchema, jsonBody("POST", tagSaveSchema.parse(save))),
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
	return useQuery({
		queryKey: queryKeys.person(id),
		queryFn: ({ signal }) => overviewApi.person(id, signal),
	});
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

export function useTagSave(form: TagSave, close: () => void) {
	const client = useQueryClient();
	const save = useChange(
		(base: Tag | undefined) => overviewApi.saveTag(base, form),
		(tag, _base, finish) => finish(`/tags?id=${tag.id}`, close),
	);
	// The refusal can arrive before the event, or while the stream is disconnected.
	function reconcile(error: Error, base: Tag | undefined) {
		if (!base || !(error instanceof ApiError)) return;
		const stored = tagSchema.safeParse(error.details.stored).data;
		if (error.code !== "not_found" && !(error.reason === "tag_changed" && stored?.id === base.id))
			return;
		client.setQueryData<TagList>(queryKeys.tags, (list) => {
			if (!list) return list;
			return {
				items: list.items.flatMap((tag) => {
					if (tag.id !== base.id || tag.name !== base.name || tag.category !== base.category)
						return [tag];
					return stored ? [{ ...tag, ...stored }] : [];
				}),
			};
		});
		void client.invalidateQueries({ queryKey: queryKeys.tags });
	}
	return {
		...save,
		handled:
			save.error instanceof ApiError &&
			(save.error.reason === "tag_changed" || save.error.code === "not_found"),
		mutate: (base: Tag | undefined) => save.mutate(base, { onError: reconcile }),
	};
}

export function useChange<Input, Output>(
	mutationFn: (input: Input) => Promise<Output>,
	onSuccess?: (result: Output, input: Input, finish: FinishSave) => void,
) {
	const client = useQueryClient();
	const finish = useSaveCompletion();
	return useSubmission({
		mutationFn,
		onSuccess: (result, input) => {
			if (!onSuccess) return;
			// Review corrections return a contact and close their inline editor.
			const person =
				result && typeof result === "object" && "isSelf" in result
					? personDetailSchema.safeParse(result).data
					: undefined;
			const done = () => onSuccess(result, input, finish);
			if (!person) return done();
			finish(person.isSelf ? "/me" : `/people/${person.id}`, done, () =>
				client.setQueryData(queryKeys.person(person.id), person),
			);
		},
		onSettled: (_data, error) => {
			// A multi-step write may already have committed its first step.
			for (const root of overviewRoots)
				void client.invalidateQueries({ queryKey: [root], refetchType: error ? "none" : "active" });
		},
	});
}

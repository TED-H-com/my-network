import type { QueryClient } from "@tanstack/react-query";
import type { ReviewAnswer } from "../../../shared/review-answer.ts";
import { queryKeys } from "../../data/keys.ts";

export type Answer = (value: ReviewAnswer) => void;

export function refreshPair(client: QueryClient, first: string, second: string) {
	for (const queryKey of [queryKeys.review, queryKeys.person(first), queryKeys.person(second)])
		void client.invalidateQueries({ queryKey });
}

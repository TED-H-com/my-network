import { type UseMutationOptions, useMutation } from "@tanstack/react-query";
import { useRef, useState } from "react";

/** One in-flight submission per action. Query's pending notification can arrive after a second click. */
export function useSubmission<Result, Input = void>(
	options: UseMutationOptions<Result, Error, Input>,
) {
	// Pin the submitting render's closures too, including forms whose mutation reads local state.
	const [submitted, setSubmitted] = useState<typeof options>();
	const mutation = useMutation(submitted ?? options);
	const pending = useRef<Promise<Result> | null>(null);
	type Args = Parameters<typeof mutation.mutateAsync>;

	function mutateAsync(...args: Args) {
		if (!pending.current) {
			setSubmitted(options);
			pending.current = Promise.resolve()
				.then(() => mutation.mutateAsync(...args))
				.finally(() => {
					pending.current = null;
					setSubmitted(undefined);
				});
		}
		return pending.current;
	}

	function mutate(...args: Args) {
		// As with useMutation.mutate, the observer exposes the error to the screen.
		void mutateAsync(...args).catch(() => {});
	}

	return { ...mutation, isPending: !!submitted || mutation.isPending, mutate, mutateAsync };
}

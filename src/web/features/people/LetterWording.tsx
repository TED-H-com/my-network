import { useQueryClient } from "@tanstack/react-query";
import { type RefObject, useLayoutEffect, useRef } from "react";
import {
	type ReadDestination,
	type WordingRequest,
	wordingRequestSchema,
} from "../../../shared/api.ts";
import { errorText } from "../../data/errors.ts";
import { queryKeys } from "../../data/keys.ts";
import { peopleApi } from "../../data/people.ts";
import { useSubmission } from "../../data/submission.ts";
import { useT } from "../../i18n/index.tsx";
import { Button, useConfirm } from "../../ui/index.ts";
import { usePeopleSettings } from "./shared.tsx";

type Wording = Pick<WordingRequest, "subject" | "message">;

function Preview({ subject, message, language }: WordingRequest) {
	const t = useT();
	return (
		<span className="mt-3 block space-y-2 whitespace-pre-wrap wrap-anywhere text-ink-primary">
			<span className="block">
				{t("people.letter.language")} ·{" "}
				<span lang={language}>{t(language === "en" ? "nav.langEn" : "nav.langZhTw")}</span>
			</span>
			{(["subject", "message"] as const).map((key) => (
				<span key={key} className="block">
					<strong className="block">{t(`people.letter.${key}`)}</strong>
					<span lang={language}>{key === "subject" ? subject : message}</span>
				</span>
			))}
		</span>
	);
}

export function LetterWording({
	draft,
	heading,
	apply,
}: {
	draft: WordingRequest;
	heading: RefObject<HTMLHeadingElement | null>;
	apply: (wording: Wording) => void;
}) {
	const t = useT();
	const confirm = useConfirm();
	const client = useQueryClient();
	const { data } = usePeopleSettings();
	const ai = data?.ai;
	const opener = useRef<HTMLButtonElement>(null);
	const suggestion = useSubmission({
		mutationFn: peopleApi.wording,
		gcTime: 0,
		networkMode: "always",
		onSettled: () => {
			void client.invalidateQueries({ queryKey: queryKeys.dashboard });
		},
	});
	const { error, isPending, data: result } = suggestion;
	const destination =
		data?.followupWording.enabled &&
		ai?.provider &&
		ai.model.trim() &&
		(ai.provider === "openai-compatible" ? ai.baseUrl : ai.hasApiKey)
			? { provider: ai.provider, baseUrl: ai.baseUrl }
			: null;
	const input = wordingRequestSchema.safeParse(draft);
	const label = t("people.letter.suggest");
	const discarded = useRef(false);
	useLayoutEffect(() => {
		if (!result && (error || discarded.current)) {
			discarded.current = false;
			(opener.current ?? heading.current)?.focus();
		}
	}, [error, result, heading]);

	async function ask(destination: ReadDestination) {
		if (!input.success) return;
		const provider =
			t(`admin.providers.${destination.provider}`) +
			(destination.baseUrl ? ` (${destination.baseUrl})` : "");
		if (
			await confirm({
				title: label,
				description: (
					<>
						{t("people.letter.disclosure", { provider })}
						<Preview {...input.data} />
					</>
				),
			})
		)
			suggestion.mutate({ draft: input.data, destination });
	}

	return (
		<>
			{destination && !result && (
				<div className="space-y-2">
					<Button
						ref={opener}
						variant="secondary"
						aria-disabled={!input.success}
						className="aria-disabled:opacity-55"
						loading={isPending}
						onClick={() => ask(destination)}
					>
						{label}
					</Button>
					{!input.success && (
						<p className="text-sm text-ink-secondary">{t("people.letter.limits")}</p>
					)}
				</div>
			)}
			<p role="status" className={isPending ? undefined : "sr-only"}>
				{isPending ? t("people.letter.running") : result && t("people.letter.suggestion")}
			</p>
			{error && (
				<p role="alert" className="text-danger-700">
					{errorText(t, error, { conflict: "cards.destinationChanged" })}
				</p>
			)}
			{result && (
				<div className="space-y-3 rounded-xl border border-hairline bg-surface-subtle p-4">
					<h3 className="font-semibold">{t("people.letter.suggestion")}</h3>
					<Preview language={suggestion.variables.draft.language} {...result} />
					<div className="flex flex-wrap gap-2">
						<Button
							onClick={() => {
								apply(result);
								suggestion.reset();
							}}
						>
							{t("people.letter.use")}
						</Button>
						<Button
							variant="secondary"
							onClick={() => {
								discarded.current = true;
								suggestion.reset();
							}}
						>
							{t("people.letter.discard")}
						</Button>
					</div>
				</div>
			)}
		</>
	);
}

import { type QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import { Search, SlidersHorizontal } from "lucide-react";
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { useLocation } from "wouter";
import { useHistoryState } from "wouter/use-browser-location";
import { z } from "zod";
import { MAX_QUESTION_LENGTH, type PeopleQuery, peopleQuerySchema } from "../../../shared/api.ts";
import { joinBilingual } from "../../../shared/bilingual.ts";
import { ORG_KINDS } from "../../../shared/vocab.ts";
import { queryKeys } from "../../data/keys.ts";
import { peopleApi, peopleUrl } from "../../data/people.ts";
import { useCurrentScreen } from "../../data/saveCompletion.tsx";
import { useSubmission } from "../../data/submission.ts";
import { joinSentences, useLanguage, useT } from "../../i18n/index.tsx";
import { hasOpenDialog } from "../../ui/focus.ts";
import {
	Button,
	Checkbox,
	DateField,
	IconButton,
	SearchInput,
	Sheet,
	Switch,
	TagChip,
	useConfirm,
} from "../../ui/index.ts";
import { dates, filters, toggle } from "./model.ts";
import { Choice, Loading, listKey, Problem, useOnline, useProvider, useTags } from "./shared.tsx";

function FilterSheet({
	query,
	close,
	apply,
}: {
	query: PeopleQuery;
	close: () => void;
	apply: (query: PeopleQuery) => void;
}) {
	const t = useT();
	const tags = useTags();
	const [draft, set] = useState(query);
	const valid = peopleQuerySchema.safeParse(draft).success;
	return (
		<Sheet
			open
			title={t("people.filter")}
			onClose={close}
			footer={
				<>
					<Button variant="secondary" onClick={() => set(peopleQuerySchema.parse({}))}>
						{t("people.reset")}
					</Button>
					<Button disabled={!valid} onClick={() => apply(draft)}>
						{t("people.apply")}
					</Button>
				</>
			}
		>
			<div className="grid gap-4 [overflow-wrap:anywhere]">
				{(["sort", "followup", "face", "self"] as const).map((key) => (
					<Choice
						key={key}
						label={t(`people.${key}`)}
						values={peopleQuerySchema.shape[key].unwrap().options}
						value={draft[key]}
						display={(v) => t(`people.choice.${v}`)}
						change={(value) => set({ ...draft, [key]: value })}
					/>
				))}
				<Checkbox
					label={t("people.choice.archived")}
					checked={draft.status === "archived"}
					onCheckedChange={(v) => set({ ...draft, status: v ? "archived" : "active" })}
				/>
				<fieldset className="min-w-0">
					<legend className="text-sm font-medium">{t("nav.tags")}</legend>
					{!tags.data ? (
						<Loading query={tags} />
					) : (
						<div className="flex flex-wrap gap-x-4">
							{tags.data.items.map((tag) => (
								<Checkbox
									key={tag.id}
									label={tag.name}
									checked={draft.tagIds.includes(tag.id)}
									disabled={!draft.tagIds.includes(tag.id) && draft.tagIds.length >= 50}
									onCheckedChange={() => set({ ...draft, tagIds: toggle(draft.tagIds, tag.id) })}
								/>
							))}
						</div>
					)}
				</fieldset>
				<fieldset className="min-w-0">
					<legend className="text-sm font-medium">{t("people.orgKind")}</legend>
					<div className="grid grid-cols-2">
						{ORG_KINDS.map((kind) => (
							<Checkbox
								key={kind}
								label={t(`people.org.${kind}`)}
								checked={draft.orgKinds.includes(kind)}
								onCheckedChange={() => set({ ...draft, orgKinds: toggle(draft.orgKinds, kind) })}
							/>
						))}
					</div>
				</fieldset>
				{dates.map((key) => (
					<DateField
						key={key}
						label={t(`people.${key}`)}
						value={draft[key] ?? ""}
						onValueChange={(value) => set({ ...draft, [key]: value || undefined })}
					/>
				))}
				{!valid && <p role="alert">{t("people.badQuery")}</p>}
			</div>
		</Sheet>
	);
}

const reading = z.object({
	question: z.string(),
	understood: z.string(),
	fallback: z.boolean(),
	provider: z.string(),
});

function useFilterChips(query: PeopleQuery) {
	const t = useT();
	const { language } = useLanguage();
	const tags = useTags();
	const org = query.organizationId ?? "";
	const organization = useQuery({
		queryKey: queryKeys.organization(org),
		queryFn: () => peopleApi.organization(org),
		enabled: !!org,
	});
	return filters(
		query,
		tags.data?.items ?? [],
		organization.data ? joinBilingual(organization.data.name) : "",
		t,
		language,
	);
}

/** Ask once for an incoming question and ignore replies after navigating away. */
function useQuestionSearch(
	query: PeopleQuery,
	question: string,
	disclosedProvider: string | undefined,
	go: ReturnType<typeof useLocation>[1],
) {
	const t = useT();
	const { provider, pending } = useProvider();
	const confirm = useConfirm();
	const client = useQueryClient();
	const online = useOnline();
	const [disclosed, acknowledge] = useState(disclosedProvider);
	const seen = useRef(false);
	const current = useCurrentScreen();
	const ask = useSubmission({
		mutationFn: (value: string) => peopleApi.ask(value, query.limit),
		retry: false,
	});
	async function run(value: string) {
		if (!value.trim() || value.length > MAX_QUESTION_LENGTH || !online || pending || ask.isPending)
			return;
		if (disclosed !== provider) {
			const ok = await confirm({
				title: t("people.ask"),
				description: (
					<>
						<span className="[overflow-wrap:anywhere]">“{value}”</span> ·{" "}
						{t("people.privacy", { provider })}
					</>
				),
			});
			if (!ok) {
				if (question && current()) go(peopleUrl(query), { replace: true });
				return;
			}
			acknowledge(provider);
		}
		if (!current()) return;
		ask.mutate(value, {
			onSuccess: (result) => {
				if (!current()) return;
				// Replace an incoming question with plain filters so reload and history never repeat a charge.
				client.setQueryData(listKey(result.query), {
					pages: [result.people],
					pageParams: [result.query.cursor],
				});
				go(peopleUrl(result.query), {
					replace: !!question,
					state: {
						provider,
						question: value,
						understood: result.understood,
						fallback: result.fallback,
					},
				});
			},
		});
	}
	const runIncoming = useEffectEvent(run);
	useEffect(() => {
		if (question && online && !pending && !seen.current) {
			seen.current = true;
			void runIncoming(question);
		}
	}, [question, online, pending]);
	return { ask, run, online, pending };
}

type SearchFocus = "filters" | Parameters<HTMLInputElement["setSelectionRange"]>;

// A query replaces the directory, and leaving a selected contact replaces People too.
// Share focus only between the old and new forms in the same owner's commit.
const pendingFocus = new WeakMap<QueryClient, SearchFocus>();

function useSearchFocus(path: string) {
	const owner = useQueryClient();
	const form = useRef<HTMLFormElement>(null);
	const filters = useRef<HTMLButtonElement>(null);
	const submission = useRef<{ url: string; filterSource?: Element | null } | null>(null);
	useLayoutEffect(() => {
		const input = form.current?.querySelector<HTMLInputElement>('input[type="search"]');
		const focus = pendingFocus.get(owner);
		pendingFocus.delete(owner);
		if (focus && document.activeElement === document.body && !hasOpenDialog()) {
			if (focus === "filters") filters.current?.focus();
			else {
				input?.focus();
				input?.setSelectionRange(...focus);
			}
		}
		const previousSearch = window.location.search;
		return () => {
			const active = document.activeElement;
			const next = submission.current;
			const { pathname, search } = window.location;
			// A layout change has no destination. History within the list can
			// keep the caret, but crossing routes requires this exact submission.
			if (next) {
				if (next.url !== pathname + search) return;
			} else if (pathname !== path || search === previousSearch) return;
			if (next?.filterSource !== undefined) {
				if (next.filterSource !== active) return;
				pendingFocus.set(owner, "filters");
			} else {
				if (!input || input !== active || hasOpenDialog()) return;
				pendingFocus.set(owner, [
					input.selectionStart,
					input.selectionEnd,
					input.selectionDirection ?? "none",
				]);
			}
			// A bad query or a phone detail can leave no replacement form.
			queueMicrotask(() => pendingFocus.delete(owner));
		};
	}, [owner, path]);
	return { form, filters, submission };
}

function useSearchBar(query: PeopleQuery, question: string) {
	const [path, go] = useLocation();
	const focus = useSearchFocus(path);
	const state = reading.safeParse(useHistoryState()).data;
	const chips = useFilterChips(query);
	const [open, show] = useState(false);
	const [ai, switchMode] = useState(Boolean(question || state));
	const [text, set] = useState(question || state?.question || query.q);
	const { ask, run, online, pending } = useQuestionSearch(query, question, state?.provider, go);

	function apply(next: PeopleQuery) {
		const url = peopleUrl({ ...next, cursor: undefined, from: undefined });
		// Let the ordinary overlay restore its opener if the form will stay mounted.
		if (url === window.location.pathname + window.location.search) show(false);
		else focus.submission.current = open ? { url, filterSource: document.activeElement } : { url };
		go(url);
	}

	function changeMode(value: boolean) {
		switchMode(value);
		set(value ? "" : query.q);
		ask.reset();
		if (question && !value) go(peopleUrl(query), { replace: true });
	}

	return {
		focus,
		query,
		state,
		chips,
		open,
		show,
		ai,
		changeMode,
		text,
		set,
		ask,
		run,
		online,
		pending,
		apply,
	};
}

type SearchState = ReturnType<typeof useSearchBar>;

function SearchForm({ search }: { search: SearchState }) {
	const t = useT();
	const { query, ai, text, set, apply, run, online, pending, ask, changeMode, show } = search;
	return (
		<>
			<form
				ref={search.focus.form}
				onSubmit={(event) => {
					event.preventDefault();
					if (ai) void run(text);
					else apply({ ...query, q: text });
				}}
				className="flex gap-2"
			>
				<SearchInput
					className="min-w-0 flex-1"
					value={text}
					disabled={ask.isPending}
					maxLength={ai ? MAX_QUESTION_LENGTH : 200}
					label={t(ai ? "people.ask" : "nav.search")}
					placeholder={t(ai ? "people.example" : "common.searchPlaceholder")}
					onValueChange={(value) => {
						set(value);
						if (!value && !ai && query.q) apply({ ...query, q: "" });
					}}
				/>
				<IconButton
					icon={Search}
					variant="primary"
					type="submit"
					disabled={
						!online ||
						(ai && (pending || !text.trim())) ||
						text.length > (ai ? MAX_QUESTION_LENGTH : 200)
					}
					loading={ask.isPending}
					label={t("nav.search")}
				/>
			</form>
			<div className="flex flex-wrap items-center justify-between gap-x-1">
				<Switch
					label={t("people.ask")}
					checked={ai}
					disabled={ask.isPending}
					onCheckedChange={changeMode}
				/>
				<Button
					ref={search.focus.filters}
					size="sm"
					variant="ghost"
					leadingIcon={SlidersHorizontal}
					onClick={() => show(true)}
				>
					{t("people.filter")}
				</Button>
			</div>
		</>
	);
}

export function SearchBar({ query, question }: { query: PeopleQuery; question: string }) {
	const t = useT();
	const search = useSearchBar(query, question);
	const { ai, text, state, ask, run, chips, apply, open, show } = search;
	return (
		<div className="space-y-2">
			<SearchForm search={search} />
			{ai && text.length > MAX_QUESTION_LENGTH && (
				<p role="alert">{t("people.tooLong", { n: MAX_QUESTION_LENGTH })}</p>
			)}
			{state && (
				<p className="text-sm text-brand-700" role="status">
					{joinSentences(
						state.understood && t("people.understood", { text: state.understood }),
						state.fallback && t("people.fallback"),
					)}
				</p>
			)}
			<Problem error={ask.error} retry={() => void run(text)} />
			{chips.length > 0 && (
				<div className="flex flex-wrap gap-1">
					{chips.map((chip) => (
						<TagChip
							category="function"
							className="max-w-full [&>button]:size-11 [&>button]:shrink-0"
							key={chip.key}
							label={chip.label}
							onRemove={() => apply(chip.next)}
						/>
					))}
				</div>
			)}
			{open && <FilterSheet query={query} apply={apply} close={() => show(false)} />}
		</div>
	);
}

import { useQuery } from "@tanstack/react-query";
import { Clock, UserPlus, Users } from "lucide-react";
import {
	type RefCallback,
	useCallback,
	useEffect,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { useLocation, useRouter } from "wouter";
import { type PeopleQuery, peopleQuerySchema } from "../../../shared/api.ts";
import { joinBilingual } from "../../../shared/bilingual.ts";
import type { PersonSummary } from "../../../shared/model.ts";
import { usePageHeader } from "../../app/PageHeader.tsx";
import type { RoutePageProps } from "../../app/routes.tsx";
import { queryKeys } from "../../data/keys.ts";
import { peopleApi, peopleUrl } from "../../data/people.ts";
import { useLanguage, useT } from "../../i18n/index.tsx";
import {
	Badge,
	Button,
	Checkbox,
	cx,
	EmptyState,
	ErrorState,
	IconButton,
	LoadMore,
	resolveBilingualDisplay,
	TagChip,
} from "../../ui/index.ts";
import { Detail } from "./Detail.tsx";
import { implicitPerson, toggle } from "./model.ts";
import { SearchBar } from "./Search.tsx";
import { Loading, Name, Portrait, useOnline, usePeople } from "./shared.tsx";
import { Selection } from "./Tags.tsx";

function Row({
	person,
	active,
	due,
	open,
	selected,
	selecting,
	choose,
}: {
	person: PersonSummary;
	active: boolean;
	due: boolean;
	open: () => void;
	selected: string[];
	selecting: boolean;
	choose: () => void;
}) {
	const t = useT();
	const row = useRef<HTMLButtonElement>(null);
	const timer = useRef<number | undefined>(undefined);
	const pressed = useRef(false);
	const stop = () => window.clearTimeout(timer.current);
	useEffect(() => () => window.clearTimeout(timer.current), []);
	useEffect(() => {
		if (active) row.current?.scrollIntoView({ block: "nearest" });
	}, [active]);
	const checked = selected.includes(person.id);
	const { language } = useLanguage();
	const headline = person.headline;
	const name = joinBilingual(person.name) || person.nickname || t("people.unnamed");
	return (
		<li
			className={cx(
				"flex min-w-0 items-center rounded-xl",
				active ? "lg:bg-surface-tint" : "hover:bg-surface-subtle",
			)}
		>
			<Checkbox
				className={cx("w-11 shrink-0 justify-center", !selecting && "max-lg:hidden")}
				aria-label={t("people.select", { name })}
				checked={checked}
				disabled={!checked && selected.length >= 5000}
				onCheckedChange={choose}
			/>
			<button
				type="button"
				className="flex min-w-0 flex-1 cursor-pointer touch-pan-y select-none items-center gap-3 rounded-xl py-3 pr-2 text-left"
				ref={row}
				aria-current={active ? "page" : undefined}
				onPointerDown={(event) => {
					pressed.current = false;
					if (event.pointerType === "touch")
						timer.current = window.setTimeout(() => {
							pressed.current = true;
							choose();
						}, 550);
				}}
				onPointerUp={stop}
				onPointerCancel={stop}
				onPointerLeave={stop}
				onContextMenu={(event) => event.preventDefault()}
				onClick={(event) => {
					if (pressed.current && event.detail) {
						pressed.current = false;
						return;
					}
					if (selecting) choose();
					else open();
				}}
			>
				<Portrait person={person} />
				<span className="min-w-0 flex-1 space-y-1">
					<Name person={person} />
					{headline &&
						(["title", "organization"] as const).map((key) => {
							const text = resolveBilingualDisplay(
								headline[key],
								language === "en" ? "latin" : "local",
							);
							if (!text) return null;
							const line = [text.primary, text.secondary].filter(Boolean).join(" ");
							return (
								<span key={key} title={line} className="block truncate text-sm text-ink-secondary">
									{line}
								</span>
							);
						})}
					{(due || person.tags.length > 0) && (
						<span className="flex flex-wrap gap-1">
							{due && (
								<span className="inline-flex items-center gap-1 text-xs font-medium text-warning-700">
									<Clock className="size-4" aria-hidden="true" />
									{t("people.choice.due")}
								</span>
							)}
							{person.tags.slice(0, 3).map((tag) => (
								<TagChip key={tag.id} label={tag.name} category={tag.category} />
							))}
							{person.tags.length > 3 && <Badge>+{person.tags.length - 3}</Badge>}
						</span>
					)}
				</span>
			</button>
		</li>
	);
}

function watchDesktop(callback: () => void) {
	const media = window.matchMedia("(min-width: 1024px)");
	media.addEventListener("change", callback);
	return () => media.removeEventListener("change", callback);
}

type DirectoryProps = {
	query: PeopleQuery;
	id: string | undefined;
	question: string;
	listRef: RefCallback<HTMLElement>;
};

function useDirectoryHeader({ query, id }: DirectoryProps, desktop: boolean, create: () => void) {
	const t = useT();
	usePageHeader({
		title: t(id ? "nav.personDetail" : "nav.people"),
		back: id ? peopleUrl(query) : false,
		actions: (!id || desktop) && (
			<>
				<Button className="max-md:hidden" leadingIcon={UserPlus} onClick={create}>
					{t("people.create")}
				</Button>
				<IconButton
					className="md:hidden"
					icon={UserPlus}
					label={t("people.create")}
					variant="primary"
					onClick={create}
				/>
			</>
		),
	});
	useEffect(() => {
		if (id) window.scrollTo(0, 0);
	}, [id]);
}

function useDirectorySelection() {
	const [selected, select] = useState<string[]>([]);
	const [selecting, setSelecting] = useState(false);

	function choose(personId: string) {
		select((old) => (old.length >= 5000 && !old.includes(personId) ? old : toggle(old, personId)));
	}

	function clear() {
		select([]);
		setSelecting(false);
	}

	return { selected, selecting, setSelecting, choose, clear };
}

/** Keep the selection and queries mounted when a phone shows just the detail. */
function useDirectory(props: DirectoryProps) {
	const { query, id, question } = props;
	const [, go] = useLocation();
	const online = useOnline();
	const desktop = useSyncExternalStore(
		watchDesktop,
		() => window.matchMedia("(min-width: 1024px)").matches,
	);
	const selection = useDirectorySelection();
	const list = usePeople(query, !question && (desktop || !id));
	const dashboard = useQuery({
		queryKey: queryKeys.dashboard,
		queryFn: peopleApi.dashboard,
		enabled: desktop || !id,
		refetchInterval: 60000,
	});
	const items = list.data?.pages.flatMap((page) => page.items) ?? [];
	// Directory is keyed by search, so a new filter starts with a fresh selection.
	const [shown, setShown] = useState<string>();
	const implicit = desktop && !id ? implicitPerson(items, shown) : undefined;
	if (implicit !== shown) setShown(implicit);
	const current = id ?? implicit;
	const today = dashboard.data?.today;
	const create = () => go("/people/new");
	useDirectoryHeader(props, desktop, create);
	return { query, go, create, online, desktop, list, items, current, today, selection };
}

type DirectoryState = ReturnType<typeof useDirectory>;

function EmptyDirectory({ directory }: { directory: DirectoryState }) {
	const t = useT();
	const { query, go, create } = directory;
	return (
		<EmptyState
			icon={Users}
			title={t(peopleUrl(query) === "/people" ? "people.missing" : "people.noResults")}
			action={
				<div className="flex flex-wrap justify-center gap-2">
					<Button onClick={() => go("/capture")}>{t("nav.capture")}</Button>
					<Button variant="secondary" onClick={create}>
						{t("people.create")}
					</Button>
				</div>
			}
		/>
	);
}

function DirectoryResults({ directory }: { directory: DirectoryState }) {
	const t = useT();
	const { list, items, desktop, current, today, go, query, online } = directory;
	const { selected, selecting, setSelecting, choose } = directory.selection;
	if (!list.data || list.error) return <Loading query={list} />;
	if (!items.length) return <EmptyDirectory directory={directory} />;
	return (
		<>
			<p className="flex items-center justify-between text-sm text-ink-secondary">
				{t("people.count", { n: list.data.pages[0]?.total ?? 0 })}
				{!selected.length && (
					<Button
						size="sm"
						variant="ghost"
						className="lg:hidden"
						onClick={() => setSelecting(!selecting)}
					>
						{t(selecting ? "common.cancel" : "people.bulk")}
					</Button>
				)}
			</p>
			<ul className="divide-y divide-hairline">
				{items.map((person) => (
					<Row
						key={person.id}
						person={person}
						selected={selected}
						selecting={selecting || !!selected.length}
						choose={() => choose(person.id)}
						active={desktop && person.id === current}
						due={!!today && !!person.nextFollowupDate && person.nextFollowupDate <= today}
						open={() => go(peopleUrl(query, person.id))}
					/>
				))}
			</ul>
			<LoadMore
				hasMore={online && list.hasNextPage}
				autoLoad={false}
				loading={list.isFetchingNextPage}
				onLoadMore={() => void list.fetchNextPage()}
			/>
		</>
	);
}

function Directory(props: DirectoryProps) {
	const t = useT();
	const { query, id, question } = props;
	const directory = useDirectory(props);
	const { desktop, current, selection } = directory;
	if (!desktop && id) return <Detail key={id} id={id} />;
	return (
		<div className="grid items-start gap-6 [overflow-wrap:anywhere] lg:grid-cols-[minmax(17rem,36%)_minmax(0,1fr)]">
			<section
				ref={props.listRef}
				aria-label={t("nav.people")}
				className="min-w-0 space-y-3 lg:sticky lg:top-20 lg:max-h-[calc(100dvh-6rem)] lg:overflow-y-auto lg:border-r lg:border-hairline lg:pr-4"
			>
				<SearchBar query={query} question={question} />
				{selection.selected.length > 0 && (
					<Selection ids={selection.selected} clear={selection.clear} />
				)}
				{!question && <DirectoryResults directory={directory} />}
			</section>
			{desktop && current && <Detail key={current} id={current} />}
		</div>
	);
}

/** A new query resets the directory, including selection and pending questions.
 * Carry the caret across that commit only if the old search box owned focus. */
function useSearchFocus() {
	const caret = useRef<Parameters<HTMLInputElement["setSelectionRange"]> | null>(null);
	return useCallback((list: HTMLElement | null) => {
		const input = list?.querySelector<HTMLInputElement>('input[type="search"]');
		if (!input) return;
		if (caret.current) {
			input.focus();
			input.setSelectionRange(...caret.current);
			caret.current = null;
		}
		return () => {
			if (input === document.activeElement)
				caret.current = [
					input.selectionStart,
					input.selectionEnd,
					input.selectionDirection ?? "none",
				];
		};
	}, []);
}

export default function People({ params }: RoutePageProps) {
	// Parse the owner router’s raw query once, even while the browser shows sign-in.
	const router = useRouter();
	const search = router.searchHook(router);
	const values = new URLSearchParams(search);
	const query = peopleQuerySchema.safeParse(Object.fromEntries(values));
	const listRef = useSearchFocus();
	const t = useT();
	const [, go] = useLocation();
	if (!query.success)
		return (
			<ErrorState
				title={t("people.badQuery")}
				onRetry={() => go("/people")}
				retryLabel={t("people.reset")}
			/>
		);
	return (
		<Directory
			key={search}
			listRef={listRef}
			query={query.data}
			id={params?.id}
			question={values.get("ask")?.trim() ?? ""}
		/>
	);
}

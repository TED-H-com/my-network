import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Contact, Printer, ScanLine } from "lucide-react";
import { useEffect, useState } from "react";
import {
	blobUrl,
	type CardSummary,
	type CardSvgQuery,
	cardSvgQuerySchema,
	type ScanSheetQuery,
	scanSheetQuerySchema,
} from "../../../shared/api.ts";
import { joinBilingual } from "../../../shared/bilingual.ts";
import type { PersonDetail, PersonSummary } from "../../../shared/model.ts";
import { usePageHeader } from "../../app/PageHeader.tsx";
import {
	admin,
	cardPreview,
	digitalSheetSchema,
	digitalUrl,
	type SheetOptions,
	scanUrl,
} from "../../data/admin.ts";
import { queryKeys } from "../../data/keys.ts";
import { formatDate, joinSentences, useLanguage, useT } from "../../i18n/index.tsx";
import {
	Avatar,
	Badge,
	Button,
	Checkbox,
	EmptyState,
	ListRow,
	LoadMore,
	SearchInput,
	SegmentedControl,
	Select,
	TextField,
} from "../../ui/index.ts";
import { Loaded, Panel, useOnline } from "./common.tsx";
import { roleName } from "./logic.ts";

function People({ choose }: { choose: (person: PersonSummary) => void }) {
	const [q, setQ] = useState("");
	const online = useOnline();
	const t = useT();
	const people = useInfiniteQuery({
		queryKey: [...queryKeys.people, "print", q],
		enabled: q.trim() !== "",
		initialPageParam: undefined as string | undefined,
		queryFn: ({ pageParam }) => admin.people(q, pageParam),
		getNextPageParam: (page) => page.nextCursor,
	});
	return (
		<>
			<SearchInput maxLength={200} disabled={!online} label={t("admin.find")} onSearch={setQ} />
			{q.trim() && (
				<Loaded query={people}>
					{({ pages }) => (
						<div className="max-h-72 divide-y divide-hairline overflow-y-auto">
							{pages[0]?.total === 0 && (
								<EmptyState titleAs="h3" title={t("admin.nobody")} description={t("admin.again")} />
							)}
							{pages
								.flatMap((page) => page.items)
								.map((person) => (
									<ListRow
										key={person.id}
										disabled={!online}
										leading={
											<Avatar
												name={person.name}
												src={person.avatarSha ? blobUrl(person.avatarSha) : null}
											/>
										}
										title={joinBilingual(person.name) || person.nickname || t("admin.unnamed")}
										subtitle={person.headline && joinBilingual(person.headline.organization)}
										onClick={() => choose(person)}
										chevron
									/>
								))}
							{online && (
								<LoadMore
									hasMore={people.hasNextPage}
									loading={people.isFetchingNextPage}
									autoLoad={false}
									onLoadMore={() => void people.fetchNextPage()}
								/>
							)}
						</div>
					)}
				</Loaded>
			)}
		</>
	);
}

function Paper({
	size,
	changeSize,
	sheet,
	changeSheet,
	scan,
}: {
	size: CardSvgQuery["size"];
	changeSize: (size: CardSvgQuery["size"]) => void;
	sheet: SheetOptions;
	changeSheet: (options: SheetOptions) => void;
	scan: boolean;
}) {
	const t = useT();
	return (
		<>
			<Select
				label={t("admin.paper")}
				options={scanSheetQuerySchema.shape.paper
					.removeDefault()
					.options.map((value) => ({ value, label: t(`admin.papers.${value}`) }))}
				value={sheet.paper}
				onValueChange={(paper) => changeSheet({ ...sheet, paper: paper as SheetOptions["paper"] })}
			/>
			<Select
				label={t("admin.size")}
				options={cardSvgQuerySchema.shape.size.removeDefault().options.map((value) => ({
					value,
					label: t("admin.dimensions", { size: value.replace("x", " × ") }),
				}))}
				value={size}
				onValueChange={(v) => changeSize(v as CardSvgQuery["size"])}
			/>
			<TextField
				label={t(scan ? "admin.copies" : "admin.count")}
				type="number"
				inputMode="numeric"
				value={sheet.count || ""}
				min={1}
				max={scan ? 20 : undefined}
				step={1}
				onValueChange={(count) => changeSheet({ ...sheet, count: Number(count) })}
				error={
					scan
						? !scanSheetQuerySchema.shape.copies.safeParse(sheet.count).success && t("admin.range")
						: !digitalSheetSchema.safeParse(sheet).success && t("admin.positive")
				}
			/>
			<Checkbox
				label={t("admin.marks")}
				checked={sheet.cropMarks === "1"}
				onCheckedChange={(checked) => changeSheet({ ...sheet, cropMarks: checked ? "1" : "0" })}
			/>
		</>
	);
}
const defaults: SheetOptions = { paper: "A4", cropMarks: "1", count: 1 };
function OpenPdf({ url }: { url: string | null }) {
	const t = useT();
	const online = useOnline();
	return (
		<>
			<p>{t("admin.actual")}</p>
			<Button
				disabled={!url || !online}
				leadingIcon={Printer}
				onClick={() => url && window.open(url, "_blank", "noopener")}
			>
				{t("admin.pdf")}
			</Button>
		</>
	);
}
function Thumbnail({
	card,
	selected,
	toggle,
	limit,
}: {
	card: CardSummary;
	selected: boolean;
	toggle: () => void;
	limit: boolean;
}) {
	const { language } = useLanguage();
	const t = useT();
	const front = card.images.find((image) => image.side === "front");
	const details =
		[joinBilingual(card.name), joinBilingual(card.organization)].filter(Boolean).join(" · ") ||
		t("cards.unnamed");
	const date = card.receivedDate && formatDate(card.receivedDate, language);
	return (
		<div className="relative rounded-xl border border-hairline p-2 has-checked:border-brand-500 has-checked:bg-brand-50">
			{front && (
				<img
					className="aspect-[5/3] w-full rounded-lg bg-surface-muted object-contain"
					loading="lazy"
					alt={t("cards.cardAlt")}
					src={blobUrl(front.thumbSha ?? front.croppedSha ?? front.originalSha)}
				/>
			)}
			<Checkbox
				className="w-full gap-2! items-start! before:absolute before:inset-0 [&>span:first-child]:mt-0.5"
				checked={selected}
				disabled={(!selected && limit) || !front}
				onCheckedChange={toggle}
				label={
					<span className="block text-sm wrap-anywhere text-pretty">
						{details}
						{date && (
							<span className="inline-block max-w-full text-[0.8125rem] text-ink-secondary">
								&nbsp;·&nbsp;<time dateTime={card.receivedDate ?? undefined}>{date}</time>
							</span>
						)}
					</span>
				}
			/>
			{card.status === "draft" && <Badge tone="warning">{t("cards.status.draft")}</Badge>}
		</div>
	);
}
function Scans() {
	const [person, setPerson] = useState<PersonSummary>();
	const [selected, setSelected] = useState<CardSummary[]>([]);
	const [onlySelected, setOnlySelected] = useState(false);
	const [size, setSize] = useState<ScanSheetQuery["size"]>("90x54");
	const [backs, setBacks] = useState<ScanSheetQuery["backs"]>("none");
	const [sheet, setSheet] = useState(defaults);
	const online = useOnline();
	const t = useT();
	const cards = useInfiniteQuery({
		queryKey: [...queryKeys.cards, "print", person?.id],
		initialPageParam: undefined as string | undefined,
		queryFn: ({ pageParam }) => admin.cards(person?.id ?? "", pageParam),
		getNextPageParam: (page) => page.nextCursor,
	});
	const parsed = scanSheetQuerySchema.safeParse({
		size,
		backs,
		copies: sheet.count,
		paper: sheet.paper,
		cropMarks: sheet.cropMarks,
		cards: selected.map((c) => c.id),
	});
	return (
		<div className="grid grid-cols-1 items-start gap-6 xl:grid-cols-[minmax(0,1fr)_17rem]">
			<div className="grid min-w-0 grid-cols-1 gap-3">
				<People
					choose={(value) => {
						setPerson(value);
						setOnlySelected(false);
					}}
				/>
				<div className="flex flex-wrap items-center gap-2">
					{(person || onlySelected) && (
						<Button
							variant="secondary"
							disabled={!online}
							onClick={() => {
								setPerson(undefined);
								setOnlySelected(false);
							}}
						>
							{t("admin.showAll")}
						</Button>
					)}
					<Checkbox
						checked={onlySelected}
						label={t("admin.onlySelected")}
						onCheckedChange={setOnlySelected}
					/>
				</div>
				{person && !onlySelected && (
					<strong>{joinBilingual(person.name) || person.nickname || t("admin.unnamed")}</strong>
				)}
				<Loaded query={cards}>
					{({ pages }) => {
						const list = onlySelected ? selected : pages.flatMap((page) => page.items);
						return (
							<>
								{list.length === 0 ? (
									<EmptyState
										titleAs="h3"
										title={t("admin.noCards")}
										description={t("admin.moreCards")}
									/>
								) : (
									<div className="grid grid-cols-1 items-stretch gap-3 min-[375px]:grid-cols-2 sm:grid-cols-3">
										{list.map((card) => {
											const checked = selected.some((item) => item.id === card.id);
											return (
												<Thumbnail
													key={card.id}
													card={card}
													selected={checked}
													limit={selected.length >= 200}
													toggle={() =>
														setSelected(
															checked
																? selected.filter((item) => item.id !== card.id)
																: [...selected, card],
														)
													}
												/>
											);
										})}
									</div>
								)}
								{!onlySelected && online && (
									<LoadMore
										autoLoad={false}
										hasMore={cards.hasNextPage}
										loading={cards.isFetchingNextPage}
										onLoadMore={() => void cards.fetchNextPage()}
									/>
								)}
							</>
						);
					}}
				</Loaded>
			</div>
			<div className="grid min-w-0 grid-cols-1 gap-3 xl:sticky xl:top-20">
				<strong className="text-brand-700">{t("admin.picked", { count: selected.length })}</strong>
				<Select
					label={t("admin.backs")}
					options={scanSheetQuerySchema.shape.backs
						.removeDefault()
						.options.map((value) => ({ value, label: t(`admin.sides.${value}`) }))}
					value={backs}
					onValueChange={(v) => setBacks(v as ScanSheetQuery["backs"])}
				/>
				<Paper scan size={size} changeSize={setSize} sheet={sheet} changeSheet={setSheet} />
				<OpenPdf url={parsed.success ? scanUrl(parsed.data) : null} />
				{!selected.length && <p className="text-center text-sm">{t("admin.selectFirst")}</p>}
			</div>
		</div>
	);
}

function Preview({ image, overflow }: { image: Blob; overflow: string[] }) {
	const [src, setSrc] = useState<string>();
	const t = useT();
	useEffect(() => {
		const url = URL.createObjectURL(image);
		setSrc(url);
		return () => URL.revokeObjectURL(url);
	}, [image]);
	return (
		<>
			{src && (
				<img
					src={src}
					loading="lazy"
					alt={t("admin.svg")}
					className="aspect-[5/3] w-full rounded-xl border border-hairline object-contain"
				/>
			)}
			{overflow.length > 0 && (
				<p className="text-warning-700">{t("admin.overflow", { values: overflow.join(" · ") })}</p>
			)}
		</>
	);
}
function Design({ person }: { person: PersonDetail }) {
	const t = useT();
	const [role, setRole] = useState(person.identities[0]?.id ?? "");
	const [card, setCard] = useState(() => cardSvgQuerySchema.parse({}));
	const [sheet, setSheet] = useState(defaults);
	const identity = person.identities.find((item) => item.id === role) ?? person.identities[0];
	const id = identity?.id ?? "";
	const url = digitalUrl(person.id, id, card);
	const preview = useQuery({
		queryKey: [...queryKeys.person(person.id), "preview", url, person.updatedAt],
		queryFn: ({ signal }) => cardPreview(url, signal),
		enabled: !!id,
	});
	if (!identity)
		return <EmptyState titleAs="h3" title={t("admin.noRole")} description={t("admin.addRole")} />;
	return (
		<div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-2">
			<div className="grid min-w-0 grid-cols-1 gap-4">
				<strong>{joinBilingual(person.name) || person.nickname || t("admin.unnamed")}</strong>
				<Select
					label={t("admin.role")}
					value={id}
					onValueChange={setRole}
					options={person.identities.map((role, index) => ({
						value: role.id,
						label: joinSentences(
							t("admin.position", {
								position: index + 1,
								name: roleName(role) || t("admin.unnamed"),
							}),
							!role.isCurrent && t("admin.past"),
						),
					}))}
				/>
				<Loaded query={preview}>{(data) => <Preview {...data} />}</Loaded>
			</div>
			<div className="grid min-w-0 grid-cols-1 gap-3">
				<Select
					label={t("admin.template")}
					value={card.template}
					onValueChange={(template) =>
						setCard({ ...card, template: template as CardSvgQuery["template"] })
					}
					options={cardSvgQuerySchema.shape.template
						.removeDefault()
						.options.map((value) => ({ value, label: t(`admin.templates.${value}`) }))}
				/>
				<Select
					label={t("admin.script")}
					value={card.script}
					onValueChange={(script) => setCard({ ...card, script: script as CardSvgQuery["script"] })}
					options={cardSvgQuerySchema.shape.script
						.removeDefault()
						.options.map((value) => ({ value, label: t(`admin.scripts.${value}`) }))}
				/>
				<TextField
					label={t("admin.accent")}
					type="color"
					value={card.accent}
					className="cursor-pointer p-1"
					onValueChange={(accent) => setCard({ ...card, accent })}
				/>
				<Checkbox
					label={t("admin.withPhoto")}
					disabled={!person.avatarSha}
					checked={card.photo === "1"}
					onCheckedChange={(yes) => setCard({ ...card, photo: yes ? "1" : "0" })}
				/>
				<Paper
					scan={false}
					size={card.size}
					changeSize={(size) => setCard({ ...card, size })}
					sheet={sheet}
					changeSheet={setSheet}
				/>
				<OpenPdf
					url={
						preview.isSuccess && digitalSheetSchema.safeParse(sheet).success
							? digitalUrl(person.id, id, card, sheet)
							: null
					}
				/>
			</div>
		</div>
	);
}
function Digital() {
	const [id, setId] = useState("");
	const t = useT();
	const online = useOnline();
	const self = useQuery({ queryKey: queryKeys.self, queryFn: admin.self });
	const person = useQuery({
		queryKey: queryKeys.person(id),
		queryFn: () => admin.person(id),
		enabled: !!id && id !== "self",
	});
	return (
		<>
			<div className="grid min-w-0 grid-cols-1 gap-3">
				<Loaded query={self}>
					{(data) =>
						data.person ? (
							<Button
								className="justify-self-start"
								variant="secondary"
								disabled={!online}
								onClick={() => setId("self")}
							>
								{t("admin.me")}
							</Button>
						) : (
							<p>{t("admin.noSelf")}</p>
						)
					}
				</Loaded>
				<People choose={(item) => setId(item.id)} />
			</div>
			{id === "self" ? (
				self.data?.person && <Design key={self.data.person.id} person={self.data.person} />
			) : id ? (
				<Loaded query={person}>{(detail) => <Design key={detail.id} person={detail} />}</Loaded>
			) : (
				<EmptyState titleAs="h3" title={t("admin.pick")} description={t("admin.find")} />
			)}
		</>
	);
}

export default function Print() {
	const t = useT();
	const [type, setType] = useState<"scan" | "digital">("scan");
	usePageHeader({ title: t("nav.print") });
	return (
		<div className="grid grid-cols-1 gap-5">
			<SegmentedControl
				fullWidth
				ariaLabel={t("nav.print")}
				value={type}
				onChange={setType}
				options={[
					{ value: "scan", label: t("admin.scan") },
					{ value: "digital", label: t("admin.digital") },
				]}
			/>
			<div hidden={type !== "scan"}>
				<Panel title={t("admin.scan")} icon={ScanLine}>
					<Scans />
				</Panel>
			</div>
			{type === "digital" && (
				<Panel title={t("admin.digital")} icon={Contact}>
					<Digital />
				</Panel>
			)}
		</div>
	);
}

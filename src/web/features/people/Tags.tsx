import { Plus, Sparkles } from "lucide-react";
import { memo, useMemo, useRef, useState } from "react";
import { Link } from "wouter";
import { MAX_TAG_SUGGESTION_PEOPLE, type PeopleQuery, type TagSave } from "../../../shared/api.ts";
import { hasMatchableText } from "../../../shared/bilingual.ts";
import { PERSON_LIMITS, type PersonEdit, type TagEdit } from "../../../shared/edit.ts";
import type { PersonDetail } from "../../../shared/model.ts";
import { tagLookup, tagNameKey } from "../../../shared/tag-match.ts";
import { TAG_CATEGORIES, type TagCategory } from "../../../shared/vocab.ts";
import { exportFiles, exportSelected, peopleApi } from "../../data/people.ts";
import { useSubmission } from "../../data/submission.ts";
import { useT } from "../../i18n/index.tsx";
import { useFocusOnChange } from "../../ui/focus.ts";
import {
	Button,
	Card,
	Dialog,
	SectionHeader,
	Select,
	TagChip,
	TextField,
	useConfirm,
	useToast,
} from "../../ui/index.ts";
import { Choice, Loading, Problem, useChange, useOnline, useProvider, useTags } from "./shared.tsx";

function TagDialog({ ids, remove, close }: { ids: string[]; remove: boolean; close: () => void }) {
	const t = useT();
	const toast = useToast();
	const save = useChange(
		(tag: TagSave) => peopleApi.tag(ids, tag, remove ? "remove" : "add"),
		({ tag }, finish) =>
			finish(ids.length === 1 ? `/people/${ids[0]}` : `/tags?id=${tag.id}`, () => {
				toast.success(t("people.saved"));
				close();
			}),
	);
	return (
		<TagPicker
			close={close}
			removeCount={remove ? ids.length : 0}
			submit={save.mutate}
			pending={save.isPending}
			error={save.error}
		/>
	);
}

function TagPicker({
	close,
	removeCount = 0,
	submit,
	pending = false,
	error = null,
	selected = [],
}: {
	close: () => void;
	removeCount?: number;
	submit: (tag: TagSave & { selectedId?: string }) => void;
	pending?: boolean;
	error?: Error | null;
	selected?: TagEdit[];
}) {
	const remove = removeCount > 0;
	const t = useT();
	const tags = useTags();
	const online = useOnline();
	const confirm = useConfirm();
	const [id, pick] = useState("");
	const [confirming, setConfirming] = useState(false);
	const [name, setName] = useState("");
	const [category, setCategory] = useState<TagCategory>("custom");
	const tag = tags.data?.items.find((row) => row.id === id);
	const chosen = tag
		? { name: tag.name, category: tag.category, selectedId: tag.id }
		: { name: name.trim(), category };
	const lookup = useMemo(() => tagLookup(tags.data?.items ?? []), [tags.data]);
	const identity = (item: TagSave & { selectedId?: string | undefined }) =>
		item.selectedId ?? lookup(item)?.id ?? tagNameKey(item);
	const title = t(remove ? "people.removeTag" : "people.addTag");
	const duplicate = selected.some((item) => identity(item) === identity(chosen));
	const invalid = !hasMatchableText(chosen.name);
	const disabled = !online || !tags.data || invalid || (remove && !tag) || duplicate;
	return (
		<Dialog open={!confirming} title={title} onClose={close} dismissible={!pending}>
			<form
				onSubmit={async (event) => {
					event.preventDefault();
					event.stopPropagation();
					if (pending || confirming || disabled) return;
					if (remove) {
						setConfirming(true);
						const ok = await confirm({
							title,
							description: t("people.removeTagConfirm", { n: removeCount, tag: chosen.name }),
							tone: "danger",
						});
						setConfirming(false);
						if (!ok) return;
					}
					submit(chosen);
				}}
			>
				<fieldset disabled={pending} className="min-w-0 grid gap-4">
					{tags.data ? (
						<Select
							label={t("people.selectTag")}
							value={id}
							onValueChange={pick}
							placeholder={remove ? t("common.selectPlaceholder") : t("people.newTag")}
							options={tags.data.items.map((item) => ({
								value: item.id,
								label: `${t(`tagCategories.${item.category}`)} · ${item.name}`,
							}))}
						/>
					) : (
						<Loading query={tags} />
					)}
					{!remove && !tag && (
						<>
							<TextField
								label={t("people.tagName")}
								error={name && invalid && t("people.tagText")}
								maxLength={60}
								required
								value={name}
								onValueChange={setName}
							/>
							<Choice
								label={t("people.category")}
								values={TAG_CATEGORIES}
								value={category}
								display={(v) => t(`tagCategories.${v}`)}
								change={setCategory}
							/>
						</>
					)}
					<Problem error={error} />
					<Button type="submit" disabled={disabled} loading={pending}>
						{title}
					</Button>
				</fieldset>
			</form>
		</Dialog>
	);
}

function Suggest({ ids, single = false }: { ids: string[]; single?: boolean }) {
	const t = useT();
	const confirm = useConfirm();
	const online = useOnline();
	const { provider, pending } = useProvider();
	const request = useChange(async () => {
		const id = ids[0];
		if (single && id) return peopleApi.suggest(id);
		return peopleApi.queue(ids);
	});
	const result = request.data;
	const item = result && "reviewItemId" in result ? result.reviewItemId : undefined;
	const label = t("people.suggest");
	return (
		<div className="space-y-2">
			<Button
				variant="secondary"
				size="sm"
				leadingIcon={Sparkles}
				loading={request.isPending}
				disabled={!online || pending || ids.length > MAX_TAG_SUGGESTION_PEOPLE}
				onClick={async () => {
					if (
						await confirm({
							title: label,
							description: t("people.billed", { provider, n: ids.length }),
						})
					)
						request.mutate(undefined);
				}}
			>
				{label}
			</Button>
			<Problem error={request.error} />
			{result && (
				<div role="status" className="text-sm">
					{"queued" in result && (
						<p>
							{t("people.queued", {
								queued: result.queued,
								waiting: result.alreadyQueued,
								skipped: result.skipped,
							})}
						</p>
					)}
					{item === null ? (
						t("people.noneSuggested")
					) : (
						<Link
							className="inline-flex min-h-11 items-center text-brand-700 underline"
							href={`/review?kind=tag_suggestion${item ? `&id=${encodeURIComponent(item)}` : ""}`}
						>
							{t("people.review")}
						</Link>
					)}
				</div>
			)}
		</div>
	);
}

function TagGroups({
	tags,
	remove,
	pending = false,
}: {
	tags: TagEdit[];
	remove?: ((tag: TagEdit) => void) | undefined;
	pending?: boolean;
}) {
	const t = useT();
	const needed = tags.length - PERSON_LIMITS.tags + 1;
	return (
		<>
			{needed > 0 && (
				<p role="status" className="text-sm text-ink-secondary">
					{t(needed === 1 ? "people.removeOneToAdd" : "people.removeToAdd", { n: needed })}
				</p>
			)}
			<div className="flex flex-wrap gap-x-4 gap-y-2">
				{TAG_CATEGORIES.map((category) => {
					const group = tags.filter((tag) => tag.category === category);
					if (!group.length) return null;
					return (
						<div key={category} className="flex flex-wrap items-center gap-2">
							<h3 className="text-sm text-ink-secondary">{t(`tagCategories.${category}`)}</h3>
							<div className="flex flex-wrap gap-2">
								{group.map((tag) => (
									<TagChip
										className="max-w-full [overflow-wrap:anywhere] [&>button]:size-11"
										key={tag.selectedId ?? tag.name}
										category={category}
										label={tag.name}
										removeDisabled={pending}
										onRemove={remove ? () => remove(tag) : undefined}
									/>
								))}
							</div>
						</div>
					);
				})}
			</div>
		</>
	);
}

// Match the category groups in the DOM, including new chips that sort before other groups.
function chipIndex(tags: TagEdit[], target: TagEdit) {
	return TAG_CATEGORIES.flatMap((category) =>
		tags.filter((tag) => tag.category === category),
	).indexOf(target);
}

export const EditorTags = memo(function EditorTags({
	tags,
	change,
}: {
	tags: TagEdit[];
	change: (patch: Partial<PersonEdit>) => void;
}) {
	const t = useT();
	const [open, setOpen] = useState(false);
	const online = useOnline();
	const heading = useRef<HTMLHeadingElement>(null);
	const add = useRef<HTMLButtonElement>(null);
	const chips = useRef<HTMLDivElement>(null);
	const focus = useRef<number | null>(null);
	useFocusOnChange(tags.length, () => {
		const index = focus.current;
		focus.current = null;
		if (index === null) return;
		const buttons = chips.current?.querySelectorAll("button");
		return (
			buttons?.[index] ??
			buttons?.[index - 1] ??
			(add.current?.disabled ? heading.current : add.current)
		);
	});
	return (
		<Card className="space-y-3">
			<SectionHeader
				headingRef={heading}
				title={t("people.tags")}
				count={tags.length}
				action={
					<Button
						size="sm"
						leadingIcon={Plus}
						variant="secondary"
						ref={add}
						disabled={!online || tags.length >= PERSON_LIMITS.tags}
						onClick={() => setOpen(true)}
					>
						{t("people.addTag")}
					</Button>
				}
			/>
			<div ref={chips}>
				<TagGroups
					tags={tags}
					remove={(tag) => {
						focus.current = chipIndex(tags, tag);
						change({ tags: tags.filter((item) => item !== tag) });
					}}
				/>
			</div>
			{open && (
				<TagPicker
					selected={tags}
					close={() => setOpen(false)}
					submit={(choice) => {
						const tag: TagEdit = { ...choice, source: "user" };
						const next = [...tags, tag];
						if (next.length === PERSON_LIMITS.tags) focus.current = chipIndex(next, tag);
						change({ tags: next });
						setOpen(false);
					}}
				/>
			)}
		</Card>
	);
});

export function Tags({ person }: { person: PersonDetail }) {
	const t = useT();
	const online = useOnline();
	const confirm = useConfirm();
	const [open, set] = useState(false);
	const ids = [person.id];
	const remove = useChange((tag: TagSave) => peopleApi.tag(ids, tag, "remove"));
	return (
		<Card className="space-y-3" padding="sm">
			<TagGroups
				tags={person.tags}
				pending={remove.isPending}
				remove={
					online
						? async (tag) => {
								if (
									await confirm({
										title: t("people.removeTag"),
										description: t("people.removeTagConfirm", { n: 1, tag: tag.name }),
										tone: "danger",
									})
								)
									remove.mutate(tag);
							}
						: undefined
				}
			/>
			<Problem error={remove.error} />
			<div className="flex flex-wrap items-start gap-2">
				<Button
					size="sm"
					leadingIcon={Plus}
					variant="secondary"
					disabled={!online || person.tags.length >= PERSON_LIMITS.tags}
					onClick={() => set(true)}
				>
					{t("people.addTag")}
				</Button>
				{person.status === "active" && <Suggest ids={ids} single />}
			</div>
			{open && <TagDialog ids={ids} remove={false} close={() => set(false)} />}
		</Card>
	);
}

export function Selection({
	ids,
	query,
	clear,
}: {
	ids: string[];
	query: PeopleQuery;
	clear: () => void;
}) {
	const t = useT();
	const toast = useToast();
	const online = useOnline();
	const [tag, showTag] = useState<"add" | "remove" | null>(null);
	const [file, choose] = useState<(typeof exportFiles)[number]>("contacts.vcf");
	// Removal temporarily replaces the picker with confirmation. Remember the original
	// trigger across both dialogs. useFocusOnChange leaves an open dialog in charge.
	const tagTrigger = useRef<HTMLButtonElement>(null);
	useFocusOnChange(tag, () => tagTrigger.current);
	const download = useSubmission({
		mutationFn: () => exportSelected(file, ids, query),
		onSuccess: (n) => {
			if (n > 0)
				toast.info((translate) =>
					translate(n === 1 ? "people.exportLeftOutOne" : "people.exportLeftOut", { n }),
				);
		},
	});
	return (
		<Card tinted padding="sm" className="space-y-3">
			<div className="flex flex-wrap items-center justify-between gap-1">
				<strong>{t("people.selected", { n: ids.length })}</strong>
				<Button size="sm" variant="ghost" onClick={clear}>
					{t("common.cancel")}
				</Button>
			</div>
			<div className="flex flex-wrap items-start gap-2">
				{(["add", "remove"] as const).map((action) => (
					<Button
						key={action}
						size="sm"
						variant="secondary"
						disabled={!online || ids.length > 500}
						onClick={(event) => {
							tagTrigger.current = event.currentTarget;
							showTag(action);
						}}
					>
						{t(action === "add" ? "people.addTag" : "people.removeTag")}
					</Button>
				))}
				<Suggest ids={ids} key={ids.join(",")} />
			</div>
			{ids.length > MAX_TAG_SUGGESTION_PEOPLE && (
				<p className="text-sm">{t("people.maxSelection")}</p>
			)}
			<fieldset disabled={download.isPending} className="min-w-0">
				<Choice label={t("people.format")} values={exportFiles} value={file} change={choose} />
			</fieldset>
			<Button
				size="sm"
				loading={download.isPending}
				disabled={!online}
				onClick={() => download.mutate()}
			>
				{t("people.export")}
			</Button>
			<Problem error={download.error} />
			{tag && <TagDialog ids={ids} remove={tag === "remove"} close={() => showTag(null)} />}
		</Card>
	);
}

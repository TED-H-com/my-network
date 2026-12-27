import { useQuery } from "@tanstack/react-query";
import { Pencil, Plus } from "lucide-react";
import { useState } from "react";
import { Link } from "wouter";
import { type TagSave, tagSaveSchema } from "../../../shared/api.ts";
import { hasMatchableText } from "../../../shared/bilingual.ts";
import { parseFailure } from "../../../shared/failure.ts";
import type { TagWithCount } from "../../../shared/model.ts";
import { TAG_CATEGORIES } from "../../../shared/vocab.ts";
import { usePageHeader } from "../../app/PageHeader.tsx";
import { queryKeys } from "../../data/keys.ts";
import { overviewApi, useChange, useDashboard } from "../../data/overview.ts";
import { formatDate, useLanguage, useT } from "../../i18n/index.tsx";
import {
	Badge,
	Button,
	Card,
	EmptyState,
	IconButton,
	SectionHeader,
	Select,
	TextField,
	useConfirm,
} from "../../ui/index.ts";
import { byCategory } from "./logic.ts";
import { linkStyle, Problem, Status, useOnline } from "./Shared.tsx";

function Suggestions() {
	const t = useT();
	const { language } = useLanguage();
	const confirm = useConfirm();
	const online = useOnline();
	const query = useQuery({
		queryKey: [...queryKeys.tags, "suggestions"],
		queryFn: overviewApi.suggestions,
		refetchInterval: (current) => (current.state.data?.waiting ? 5000 : false),
	});
	const clear = useChange(overviewApi.clearFailed);
	const status = query.data;
	const count = useDashboard().data?.review.byKind.tag_suggestion;
	return (
		<Card padding="sm">
			<SectionHeader title={t("overview.jobs")} />
			<Status query={query} />
			{status && (
				<>
					<p className="text-sm text-ink-secondary">
						{t("overview.suggestStatus", { waiting: status.waiting, failed: status.failedCount })}
					</p>
					{count && count > 0 ? (
						<Link href="/review?kind=tag_suggestion" className={linkStyle}>
							{t("overview.toReview", { count })}
						</Link>
					) : null}
					{status.failed.map((item) => (
						<Link
							className="block min-h-11 py-2 text-sm text-danger-700 hover:underline"
							key={item.personId}
							href={`/people/${item.personId}`}
						>
							{formatDate(item.at, language)} ·{" "}
							{parseFailure(item.error)?.code === "quota_exceeded"
								? t("admin.quotaReached")
								: item.error}
						</Link>
					))}
					<Problem error={clear.error} />
					{status.failedCount > 0 && (
						<Button
							variant="secondary"
							disabled={!online}
							loading={clear.isPending}
							onClick={async () => {
								if (
									await confirm({
										title: t("overview.clearFailed"),
										description: t("overview.clearHelp", { count: status.failedCount }),
										tone: "danger",
										confirmLabel: t("overview.clearFailed"),
									})
								)
									clear.mutate(undefined);
							}}
						>
							{t("overview.clearFailed")}
						</Button>
					)}
				</>
			)}
		</Card>
	);
}

type TagFormProps = {
	item: TagWithCount | undefined;
	tags: TagWithCount[];
	close: () => void;
	reload: () => unknown;
};

function useTagForm({ item, tags, close, reload }: TagFormProps) {
	const online = useOnline();
	const [form, set] = useState<TagSave>(() =>
		item ? tagSaveSchema.parse(item) : { name: "", category: "custom" },
	);
	const [target, pick] = useState("");
	const kept = tags.find((tag) => tag.id === target);
	const save = useChange(() => overviewApi.saveTag(item?.id, form), close);
	const remove = useChange(overviewApi.deleteTag, close);
	const merge = useChange((id: string) => overviewApi.mergeTag(target, id), close);
	const busy = save.isPending || remove.isPending || merge.isPending;
	const invalid = !tagSaveSchema.safeParse(form).success || !hasMatchableText(form.name);
	return {
		form,
		set,
		invalid,
		online,
		busy,
		save,
		close,
		reload,
		tags,
		target,
		pick,
		kept,
		merge,
		remove,
	};
}

type TagEditor = ReturnType<typeof useTagForm>;

function TagFields({ editor }: { editor: TagEditor }) {
	const t = useT();
	const { form, set, invalid, online, busy, save, close, reload } = editor;
	return (
		<form
			className="space-y-3"
			onSubmit={(event) => {
				event.preventDefault();
				if (online && !invalid && !busy) save.mutate(undefined);
			}}
		>
			<TextField
				required
				label={t("overview.tagName")}
				maxLength={60}
				value={form.name}
				onValueChange={(name) => set({ ...form, name })}
				error={form.name && invalid ? t("overview.badValue") : undefined}
			/>
			<Select
				label={t("overview.category")}
				options={TAG_CATEGORIES.map((value) => ({ value, label: t(`tagCategories.${value}`) }))}
				value={form.category}
				onValueChange={(next) =>
					set({ ...form, category: tagSaveSchema.shape.category.parse(next) })
				}
			/>
			<Problem error={save.error} reload={reload} />
			<div className="flex flex-wrap justify-end gap-2">
				<Button variant="ghost" onClick={close}>
					{t("common.cancel")}
				</Button>
				<Button type="submit" disabled={invalid || !online} loading={save.isPending}>
					{t("overview.save")}
				</Button>
			</div>
		</form>
	);
}

type TagActionProps = { item: TagWithCount; editor: TagEditor };

function MergeTagButton({ item, editor }: TagActionProps) {
	const t = useT();
	const confirm = useConfirm();
	const { online, kept, merge } = editor;
	return (
		<Button
			variant="secondary"
			disabled={!online || !kept}
			loading={merge.isPending}
			onClick={async () => {
				if (
					kept &&
					(await confirm({
						title: t("overview.mergeTag"),
						description: (
							<span className="wrap-anywhere">
								{t("overview.mergeTagHelp", {
									name: item.name,
									count: item.personCount,
									kept: kept.name,
									total: kept.personCount,
								})}
							</span>
						),
						confirmLabel: t("overview.merge"),
						tone: "danger",
					}))
				)
					merge.mutate(item.id);
			}}
		>
			{t("overview.mergeTag")}
		</Button>
	);
}

function DeleteTagButton({ item, editor }: TagActionProps) {
	const t = useT();
	const confirm = useConfirm();
	const { online, remove } = editor;
	return (
		<Button
			variant="danger"
			disabled={!online}
			loading={remove.isPending}
			onClick={async () => {
				if (
					await confirm({
						title: t("overview.delete"),
						description: (
							<span className="wrap-anywhere">
								{t("overview.deleteTagHelp", { name: item.name, count: item.personCount })}
							</span>
						),
						confirmLabel: t("overview.delete"),
						tone: "danger",
					})
				)
					remove.mutate(item.id);
			}}
		>
			{t("overview.delete")}
		</Button>
	);
}

function TagActions({ item, editor }: TagActionProps) {
	const t = useT();
	const { tags, target, pick, merge, remove, reload } = editor;
	return (
		<div className="space-y-3 border-t border-hairline pt-3">
			{tags.length > 1 && (
				<Select
					label={t("overview.target")}
					placeholder={t("common.selectPlaceholder")}
					value={target}
					onValueChange={pick}
					options={tags
						.filter((tag) => tag.id !== item.id)
						.map((tag) => ({
							value: tag.id,
							label: `${t(`tagCategories.${tag.category}`)} · ${tag.name}`,
						}))}
				/>
			)}
			<Problem error={merge.error ?? remove.error} reload={reload} />
			<div className="flex flex-wrap justify-end gap-2">
				{tags.length > 1 && <MergeTagButton item={item} editor={editor} />}
				<DeleteTagButton item={item} editor={editor} />
			</div>
		</div>
	);
}

function TagForm(props: TagFormProps) {
	const editor = useTagForm(props);
	return (
		<fieldset disabled={editor.busy} className="min-w-0 space-y-3 py-3">
			<TagFields editor={editor} />
			{props.item && <TagActions item={props.item} editor={editor} />}
		</fieldset>
	);
}

export default function Tags() {
	const t = useT();
	usePageHeader({ title: t("nav.tags") });
	const query = useQuery({ queryKey: queryKeys.tags, queryFn: overviewApi.tags });
	const tags = query.data?.items ?? [];
	const [editing, edit] = useState<string>();
	const close = () => edit(undefined);
	const form = (item?: TagWithCount) => (
		<TagForm
			item={item}
			tags={tags}
			close={close}
			reload={async () => {
				if ((await query.refetch()).isSuccess) close();
			}}
		/>
	);
	return (
		<div className="grid items-start gap-5 wrap-anywhere lg:grid-cols-[minmax(0,1fr)_19rem]">
			<div className="space-y-4">
				{editing === "" ? (
					<Card>{form()}</Card>
				) : (
					<Button leadingIcon={Plus} disabled={editing !== undefined} onClick={() => edit("")}>
						{t("overview.addTag")}
					</Button>
				)}
				<Status query={query} />
				{query.data && tags.length === 0 && <EmptyState title={t("overview.noTags")} />}
				{byCategory(tags).map((group) => (
					<Card as="section" padding="sm" key={group.category}>
						<SectionHeader
							title={t(`tagCategories.${group.category}`)}
							count={group.items.length}
						/>
						<div className="divide-y divide-hairline">
							{group.items.map((item) => (
								<div key={item.id}>
									<div className="flex items-center gap-2">
										<Link
											className="flex min-h-11 min-w-0 flex-1 items-center justify-between gap-3 py-2 hover:text-brand-700"
											href={`/people?tagIds=${item.id}`}
										>
											{item.name}
											<Badge>
												{t(item.personCount === 1 ? "overview.onePerson" : "overview.count", {
													count: item.personCount,
												})}
											</Badge>
										</Link>
										<IconButton
											variant="ghost"
											icon={Pencil}
											label={t("overview.editTag", { name: item.name })}
											disabled={editing !== undefined}
											onClick={() => edit(item.id)}
										/>
									</div>
									{editing === item.id && form(item)}
								</div>
							))}
						</div>
					</Card>
				))}
			</div>
			<Suggestions />
		</div>
	);
}

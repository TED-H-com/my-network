import { Plus, Sparkles } from "lucide-react";
import { useState } from "react";
import { Link } from "wouter";
import { MAX_TAG_SUGGESTION_PEOPLE, type PeopleQuery, type TagSave } from "../../../shared/api.ts";
import type { PersonDetail } from "../../../shared/model.ts";
import { TAG_CATEGORIES, type TagCategory } from "../../../shared/vocab.ts";
import { exportFiles, exportSelected, peopleApi } from "../../data/people.ts";
import { useSubmission } from "../../data/submission.ts";
import { useT } from "../../i18n/index.tsx";
import {
	Button,
	Card,
	Dialog,
	Select,
	TagChip,
	TextField,
	useConfirm,
	useToast,
} from "../../ui/index.ts";
import { Choice, Loading, Problem, useChange, useOnline, useProvider, useTags } from "./shared.tsx";

function TagDialog({ ids, remove, close }: { ids: string[]; remove: boolean; close: () => void }) {
	const t = useT();
	const tags = useTags();
	const online = useOnline();
	const toast = useToast();
	const confirm = useConfirm();
	const [id, pick] = useState("");
	const [confirming, setConfirming] = useState(false);
	const [name, setName] = useState("");
	const [category, setCategory] = useState<TagCategory>("custom");
	const tag = tags.data?.items.find((row) => row.id === id);
	const chosen = tag ?? { name: name.trim(), category };
	const title = t(remove ? "people.removeTag" : "people.addTag");
	const save = useChange(
		(tag: TagSave) => peopleApi.tag(ids, tag, remove ? "remove" : "add"),
		({ tag }, finish) =>
			finish(ids.length === 1 ? `/people/${ids[0]}` : `/tags?id=${tag.id}`, () => {
				toast.success(t("people.saved"));
				close();
			}),
	);
	return (
		<Dialog open={!confirming} title={title} onClose={close} dismissible={!save.isPending}>
			<form
				onSubmit={async (event) => {
					event.preventDefault();
					if (save.isPending || confirming || !online || !chosen.name || (remove && !tag)) return;
					if (remove) {
						setConfirming(true);
						const ok = await confirm({
							title,
							description: t("people.removeTagConfirm", { n: ids.length, tag: chosen.name }),
							tone: "danger",
						});
						setConfirming(false);
						if (!ok) return;
					}
					save.mutate(chosen);
				}}
			>
				<fieldset disabled={save.isPending} className="min-w-0 grid gap-4">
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
					<Problem error={save.error} />
					<Button
						type="submit"
						disabled={!online || !chosen.name || (remove && !tag)}
						loading={save.isPending}
					>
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

export function Tags({ person }: { person: PersonDetail }) {
	const t = useT();
	const online = useOnline();
	const confirm = useConfirm();
	const [open, set] = useState(false);
	const ids = [person.id];
	const remove = useChange((tag: TagSave) => peopleApi.tag(ids, tag, "remove"));
	return (
		<Card className="space-y-3" padding="sm">
			<div className="flex flex-wrap gap-x-4 gap-y-2">
				{TAG_CATEGORIES.map((category) => {
					const group = person.tags.filter((tag) => tag.category === category);
					return (
						group.length > 0 && (
							<div key={category} className="flex flex-wrap items-center gap-2">
								<h3 className="text-sm text-ink-secondary">{t(`tagCategories.${category}`)}</h3>
								<div className="flex flex-wrap gap-2">
									{group.map((tag) => (
										<TagChip
											className="[&>button]:size-11"
											key={tag.id}
											category={category}
											label={tag.name}
											removeDisabled={remove.isPending}
											onRemove={
												online
													? async () => {
															if (
																await confirm({
																	title: t("people.removeTag"),
																	description: t("people.removeTagConfirm", {
																		n: 1,
																		tag: tag.name,
																	}),
																	tone: "danger",
																})
															)
																remove.mutate(tag);
														}
													: undefined
											}
										/>
									))}
								</div>
							</div>
						)
					);
				})}
				<Problem error={remove.error} />
			</div>
			<div className="flex flex-wrap items-start gap-2">
				<Button
					size="sm"
					leadingIcon={Plus}
					variant="secondary"
					disabled={!online || person.tags.length >= 200}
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
						onClick={() => showTag(action)}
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

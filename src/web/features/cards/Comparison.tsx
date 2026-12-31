import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Link } from "wouter";
import type { ComparisonItem } from "../../../shared/api.ts";
import { joinBilingual } from "../../../shared/bilingual.ts";
import { usePageHeader } from "../../app/PageHeader.tsx";
import type { RoutePageProps } from "../../app/routes.tsx";
import { cardsApi } from "../../data/cards.ts";
import { ApiError } from "../../data/client.ts";
import { errorText, qrOmissionText } from "../../data/errors.ts";
import { queryKeys } from "../../data/keys.ts";
import { useSubmission } from "../../data/submission.ts";
import { useT } from "../../i18n/index.tsx";
import { pageHeading, useFocusOnChange } from "../../ui/focus.ts";
import { Badge, Button, Card, Checkbox } from "../../ui/index.ts";
import { differenceGroups, pollInterval, progress } from "./comparisonModel.ts";
import { saveReading, type Undo } from "./saveReading.ts";
import { QueryError, useOnline } from "./shared.tsx";

type Refresh = () => Promise<unknown>;

function Changes({ current, refresh }: { current: ComparisonItem; refresh: Refresh }) {
	const t = useT();
	const online = useOnline();
	const client = useQueryClient();
	// Keep the exact version the owner checked, even if another card emits a progress event.
	const [selection, setSelection] = useState<{ item: ComparisonItem; paths: Set<string> }>();
	const item = selection?.item ?? current;
	const [undo, setUndo] = useState<Undo>();
	const notice = useRef<HTMLParagraphElement>(null);
	const change = useSubmission({
		mutationFn: async (revert: Undo | undefined) => {
			if (revert) {
				await revert();
				return null;
			}
			return saveReading(
				item,
				(item.differences ?? []).filter((d) => selection?.paths.has(d.path)),
			);
		},
		onSuccess: async (next) => {
			setUndo(() => next ?? undefined);
			await client.invalidateQueries({ predicate: (q) => q.queryKey[0] !== "session" });
			setSelection(undefined);
		},
	});
	useFocusOnChange(change.status, () => notice.current);
	const conflict = change.error instanceof ApiError && change.error.code === "conflict";
	const disabled = !online || change.isPending || conflict;
	const groups = differenceGroups(t, item);
	return (
		<>
			{!groups.length && <p>{t("cards.compare.equal")}</p>}
			{groups.map((group) => (
				<fieldset key={group.key} className="min-w-0 border-t border-hairline pt-1">
					<legend className="pr-3 font-semibold">{group.name}</legend>
					{group.readOnly && <p>{t("cards.compare.printOnly")}</p>}
					{group.fields.map((field) => (
						<Checkbox
							key={field.path}
							className="w-full [&>span:last-child]:flex-1 [&>span:last-child]:min-w-0"
							disabled={group.readOnly || disabled}
							label={
								<>
									{field.label}{" "}
									{field.uncertain && <Badge tone="warning">{t("cards.compare.confirm")}</Badge>}
								</>
							}
							description={
								<span className="grid grid-cols-2 gap-3 mt-1 text-sm whitespace-pre-wrap">
									<span>
										<span className="block text-xs">{t("cards.compare.saved")}</span>
										{field.saved}
									</span>
									<span className="text-ink-primary">
										<span className="block text-xs">{t("cards.compare.read")}</span>
										{field.read}
									</span>
								</span>
							}
							checked={selection?.paths.has(field.path) ?? false}
							onCheckedChange={(checked) => {
								const paths = new Set(selection?.paths);
								if (checked) paths.add(field.path);
								else paths.delete(field.path);
								setSelection(paths.size ? { paths, item } : undefined);
							}}
						/>
					))}
				</fieldset>
			))}
			{change.error && (
				<p tabIndex={-1} ref={notice} role="alert" className="text-danger-700">
					{errorText(t, change.error, {
						conflict: item.base ? "cards.conflict" : "people.conflict",
						bad_request: "people.limits",
					})}
				</p>
			)}
			{change.isSuccess && (
				<p tabIndex={-1} ref={notice} role="status">
					{t(change.data ? "cards.compare.applied" : "cards.compare.undone")}
				</p>
			)}
			<div className="flex flex-wrap gap-2">
				{conflict ? (
					<Button
						disabled={!online}
						onClick={async () => {
							await refresh();
							setSelection(undefined);
							setUndo(undefined);
							change.reset();
						}}
					>
						{t("cards.reload")}
					</Button>
				) : (
					<>
						{groups.length > 0 && (
							<Button disabled={disabled || !selection} onClick={() => change.mutate(undefined)}>
								{t("cards.compare.apply")}
							</Button>
						)}
						{undo && (
							<Button variant="secondary" disabled={disabled} onClick={() => change.mutate(undo)}>
								{t("cards.compare.undo")}
							</Button>
						)}
					</>
				)}
			</div>
		</>
	);
}

const linkStyle = "inline-flex min-h-11 min-w-11 items-center text-brand-700 underline";
function Result({ item, refresh }: { item: ComparisonItem; refresh: Refresh }) {
	const t = useT();
	const { cardId } = item;
	const card = useQuery({ queryKey: queryKeys.card(cardId), queryFn: () => cardsApi.get(cardId) });
	const name = card.data?.name ?? item.base?.person.name;
	return (
		<Card as="section" className="grid gap-3 min-w-0 wrap-anywhere" aria-labelledby={cardId}>
			<h2 className="font-semibold text-lg" id={cardId}>
				<Link className={linkStyle} href={`/cards/${cardId}`}>
					{(name && joinBilingual(name)) || t("cards.unnamed")}
				</Link>
			</h2>
			<p role="status">{progress(t, item)}</p>
			{item.omittedQrCodes?.map((omission) => {
				const { codeId } = omission;
				const code = card.data?.codes.find((entry) => entry.id === codeId);
				return (
					<details key={codeId} className="text-sm">
						<summary className="min-h-11 cursor-pointer font-medium">
							{qrOmissionText(t, omission)}
						</summary>
						{code && (
							<>
								<strong>
									{t(`capture.${code.side}`)} · {code.format}
								</strong>
								<p className="whitespace-pre-wrap wrap-anywhere">{code.text}</p>
							</>
						)}
					</details>
				);
			})}
			{item.status === "done" && <Changes current={item} refresh={refresh} />}
		</Card>
	);
}

export default function Comparison({ params }: RoutePageProps) {
	const t = useT();
	const id = params?.id ?? "";
	usePageHeader({ title: t("cards.compare.title"), back: "/cards" });
	useEffect(() => {
		pageHeading()?.focus();
	}, []);
	const query = useQuery({
		queryKey: [...queryKeys.cards, "comparison", id],
		queryFn: () => cardsApi.comparison(id),
		gcTime: 0,
		refetchInterval: (q) => pollInterval(q.state.data),
	});
	const expired = query.error instanceof ApiError && query.error.code === "not_found";
	return (
		<div className="grid gap-4">
			{expired ? (
				<p>{t("cards.compare.expired")}</p>
			) : (
				<>
					<QueryError query={query} />
					{query.isPending && <p role="status">{t("common.loading")}</p>}
					{query.data?.items.map((item) => (
						<Result key={`${id}/${item.cardId}`} item={item} refresh={query.refetch} />
					))}
				</>
			)}
			<Link className={linkStyle} href="/cards">
				{t("nav.cards")}
			</Link>
		</div>
	);
}

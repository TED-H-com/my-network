import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { joinBilingual } from "../../../shared/bilingual.ts";
import { parseCheckReason } from "../../../shared/extraction.ts";
import type { PersonDetail } from "../../../shared/model.ts";
import type { FieldUncertainPayload } from "../../../shared/review.ts";
import { cardsApi } from "../../data/cards.ts";
import { queryKeys } from "../../data/keys.ts";
import { overviewApi, useChange, usePerson } from "../../data/overview.ts";
import { joinSentences, useLanguage, useT } from "../../i18n/index.tsx";
import { useFocusOnChange } from "../../ui/focus.ts";
import { Button, Select, TextField, useToast } from "../../ui/index.ts";
import { fieldLabel, hasCorrection, matchingPath, personDocument, targets } from "./logic.ts";
import { useReviewNotice } from "./ReviewNotices.tsx";
import { Problem, Status, useOnline } from "./Shared.tsx";

type Field = FieldUncertainPayload["fields"][number];

function Editor({
	person,
	field,
	close,
	saved,
	reload,
}: {
	person: PersonDetail;
	field: Field;
	close: () => void;
	saved: (text: string) => void;
	reload: () => Promise<boolean>;
}) {
	const t = useT();
	const toast = useToast();
	const online = useOnline();
	const [snapshot] = useState(person);
	const save = personDocument(snapshot);
	const options = targets(save);
	const [path, choose] = useState(() => matchingPath(save, field.path, field.value));
	const target = options.find((item) => item.path === path);
	const [value, set] = useState(target?.value ?? "");
	const remember = useReviewNotice();
	function finish() {
		remember(null);
		close();
	}
	const client = useQueryClient();
	const change = useChange(
		(input: typeof save) => overviewApi.savePerson(snapshot.id, input),
		(result) => {
			client.setQueryData(queryKeys.person(result.id), result);
			const corrected = targets(personDocument(result)).find((item) => item.path === path);
			toast.success(t("overview.corrected"));
			if (corrected) saved(corrected.value);
			finish();
		},
	);
	return (
		<form
			onSubmit={(event) => {
				event.preventDefault();
				if (target && online && hasCorrection(value, target.value) && !change.isPending) {
					target.set(value);
					change.mutate(save);
				}
			}}
		>
			<fieldset disabled={change.isPending} className="min-w-0 space-y-3">
				<Select
					autoFocus={!target}
					label={t("overview.field")}
					hint={t("overview.correctHelp")}
					value={path}
					placeholder={t("common.selectPlaceholder")}
					onValueChange={(next) => {
						remember(null);
						choose(next);
						set(options.find((item) => item.path === next)?.value ?? "");
					}}
					options={options.map((item) => ({
						value: item.path,
						label: [fieldLabel(item.path, t), item.context, item.value].filter(Boolean).join(" · "),
					}))}
				/>
				{target && (
					<>
						<p className="text-sm">
							{t("overview.currentValue")} · {target.value || t("overview.reviewEmptyValue")}
						</p>
						<TextField
							autoFocus
							label={t("overview.correction")}
							required
							maxLength={target.max}
							value={value}
							onValueChange={(next) => {
								set(next);
								remember(
									hasCorrection(next, target.value)
										? {
												personId: snapshot.id,
												name: joinBilingual(snapshot.name) || snapshot.nickname,
												path,
												value: next,
											}
										: null,
								);
							}}
							hint={path.includes(".organization.") ? t("overview.relink") : undefined}
						/>
					</>
				)}
				<Problem
					error={change.error}
					reload={async () => {
						if (await reload()) finish();
					}}
				/>
				<div className="flex flex-wrap gap-2">
					<Button variant="ghost" disabled={change.isPending} onClick={finish}>
						{t("common.cancel")}
					</Button>
					<Button
						type="submit"
						loading={change.isPending}
						disabled={!target || !hasCorrection(value, target.value) || !online}
					>
						{t("overview.save")}
					</Button>
				</div>
			</fieldset>
		</form>
	);
}

function LoadEditor({
	id,
	field,
	close,
	saved,
}: {
	id: string;
	field: Field;
	close: () => void;
	saved: (text: string) => void;
}) {
	const query = usePerson(id);
	return (
		<>
			<Status query={query} />
			{query.data && (
				<Editor
					person={query.data}
					saved={saved}
					field={field}
					close={close}
					reload={async () => (await query.refetch()).isSuccess}
				/>
			)}
		</>
	);
}

export function Corrections({
	cardId,
	fields,
	id,
	checked,
}: {
	fields: Field[];
	cardId: string | null;
	id: string | null;
	checked: () => void;
}) {
	const t = useT();
	const { language } = useLanguage();
	// Paths refer to positions on the original card, which may differ from the merged person.
	const card = useQuery({
		queryKey: queryKeys.card(cardId ?? ""),
		queryFn: () => cardsApi.get(cardId ?? ""),
		enabled: !!cardId,
	});
	const [editing, edit] = useState<Field>();
	// Cancel and save both give focus back to the row's button. A saved correction leaves the
	// question open until the owner confirms the rest.
	const triggerRow = useRef<HTMLElement | null>(null);
	useFocusOnChange(editing, () => (!editing ? triggerRow.current?.querySelector("button") : null));
	const [changes, setChanges] = useState(new Map<string, string>());
	return (
		<>
			{cardId && <Status query={card} />}
			{fields.map((field) => {
				const parsed = parseCheckReason(field.reason);
				return (
					<div className="space-y-2 rounded-xl bg-surface-subtle p-3" key={field.path}>
						<strong className="text-sm">
							{fieldLabel(field.path, t, card.data?.draft, language === "en" ? "latin" : "local")}
						</strong>
						<p>
							{joinSentences(
								t("overview.readValue"),
								field.value || t("overview.reviewEmptyValue"),
							)}
						</p>
						{changes.has(field.path) && (
							<p className="text-sm font-medium text-success-700">
								{t("overview.correction")} · {changes.get(field.path)}
							</p>
						)}
						<p className="text-sm text-warning-700">
							{parsed
								? t(`overview.check.${parsed.code}`, { detail: parsed.detail })
								: field.reason}
						</p>
						{id &&
							(editing?.path === field.path ? (
								<LoadEditor
									id={id}
									field={field}
									close={() => edit(undefined)}
									saved={(text) => setChanges(new Map(changes).set(field.path, text))}
								/>
							) : (
								<Button
									variant="secondary"
									disabled={!!editing}
									onClick={(event) => {
										triggerRow.current = event.currentTarget.parentElement;
										edit(field);
									}}
								>
									{t("overview.correct")}
								</Button>
							))}
					</div>
				);
			})}
			<Button fullWidth disabled={!!editing} onClick={checked}>
				{t("overview.checked")}
			</Button>
		</>
	);
}

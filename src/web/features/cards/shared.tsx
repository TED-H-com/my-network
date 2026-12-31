import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useRef, useState } from "react";
import { Link } from "wouter";
import { type Relationship, relationshipSchema } from "../../../shared/confirm.ts";
import type { PersonSummary } from "../../../shared/model.ts";
import { cardsApi } from "../../data/cards.ts";
import { queryKeys } from "../../data/keys.ts";
import { gapAfter, useT } from "../../i18n/index.tsx";
import { useFocusOnChange } from "../../ui/focus.ts";
import { Button, DateField, TextArea, TextField } from "../../ui/index.ts";
import { personLabel } from "../people/model.ts";
import { PersonSearch } from "../people/PersonSearch.tsx";

export { QueryError, useOnline } from "../QueryError.tsx";

const cardSettings = {
	queryKey: [...queryKeys.settings, "card-provider"],
	queryFn: cardsApi.settings,
};
export function usePreferences() {
	return useQuery({ ...cardSettings, select: (settings) => settings.preferences }).data;
}
export function useProvider() {
	return useQuery({
		...cardSettings,
		select: (settings) => settings.ai.provider,
	});
}
export function useInvalidate() {
	const client = useQueryClient();
	return useCallback(
		() => void client.invalidateQueries({ predicate: (query) => query.queryKey[0] !== "session" }),
		[client],
	);
}
export function ManualNote() {
	const t = useT();
	return (
		<p className="text-sm text-ink-secondary">
			{t("cards.manual")}
			{gapAfter(t("cards.manual"))}
			<Link
				className="inline-flex items-center min-h-11 font-medium text-brand-700 underline"
				href="/settings"
			>
				{t("nav.settings")}
			</Link>
		</p>
	);
}
interface RelationshipProps {
	value: Relationship;
	onChange: (value: Relationship) => void;
}
interface IntroducerProps extends RelationshipProps {
	sharedOnly?: false;
	holderId?: string | null;
	introducer: PersonSummary | null;
	onPick: (person: PersonSummary | null) => void;
}

function Introducer({ value, onChange, introducer, onPick, holderId = null }: IntroducerProps) {
	const t = useT();
	const [open, setOpen] = useState(false);
	const button = useRef<HTMLButtonElement>(null);
	useFocusOnChange(value.introducerPersonId, () => button.current);
	function close() {
		setOpen(false);
		button.current?.focus();
	}
	if (value.introducerPersonId !== null) {
		const name = introducer
			? personLabel(introducer, t("cards.unnamed"))
			: value.introducerText || t("cards.unnamed");
		const label = t("capture.introducedBy");
		return (
			<div className="flex flex-wrap items-center gap-2 [overflow-wrap:anywhere]">
				<span>
					{label}
					{gapAfter(label)}
					<Link
						className="inline-flex min-h-11 min-w-11 max-w-full items-center justify-center text-brand-700 underline"
						href={`/people/${value.introducerPersonId}`}
					>
						{name}
					</Link>
				</span>
				<Button
					ref={button}
					variant="secondary"
					aria-label={t("capture.unlinkPerson", { name })}
					onClick={() => {
						onPick(null);
						onChange({ ...value, introducerPersonId: null });
					}}
				>
					{t("capture.unlink")}
				</Button>
			</div>
		);
	}
	return (
		<fieldset
			className="min-w-0 space-y-3"
			onKeyDownCapture={(event) => {
				if (open && event.key === "Escape") {
					event.preventDefault();
					event.stopPropagation();
					close();
				}
			}}
		>
			<Button
				ref={button}
				variant="secondary"
				aria-expanded={open}
				onClick={() => (open ? close() : setOpen(true))}
			>
				{t("capture.linkContact")}
			</Button>
			{open && (
				<PersonSearch
					excludeId={holderId}
					pick={(person) => {
						setOpen(false);
						onPick(person);
						onChange({
							...value,
							introducerPersonId: person.id,
							// Text of only spaces counts as empty: the server would save it as no text.
							introducerText: value.introducerText.trim()
								? value.introducerText
								: personLabel(person, t("cards.unnamed")),
						});
					}}
				/>
			)}
		</fieldset>
	);
}

export function RelationshipFields(
	props: IntroducerProps | (RelationshipProps & { sharedOnly: true }),
) {
	const { value, onChange } = props;
	const t = useT();
	return (
		<div className="grid gap-3">
			<DateField
				label={t("capture.date")}
				value={value.receivedDate ?? ""}
				max="9999-12-31"
				onValueChange={(date) => onChange({ ...value, receivedDate: date || null })}
				error={
					!relationshipSchema.shape.receivedDate.safeParse(value.receivedDate).success &&
					t("capture.dateError")
				}
			/>
			<TextField
				label={t("capture.occasion")}
				value={value.occasion}
				maxLength={500}
				onValueChange={(occasion) => onChange({ ...value, occasion })}
			/>
			{!props.sharedOnly && (
				<>
					<TextField
						label={t("capture.introducer")}
						value={value.introducerText}
						maxLength={200}
						error={value.introducerText.length > 200 && t("people.tooLong", { n: 200 })}
						onValueChange={(introducerText) => onChange({ ...value, introducerText })}
					/>
					<Introducer {...props} />
					<TextArea
						label={t("capture.note")}
						value={value.note}
						maxLength={4000}
						rows={3}
						onValueChange={(note) => onChange({ ...value, note })}
					/>
				</>
			)}
		</div>
	);
}

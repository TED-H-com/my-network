import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useCallback, useSyncExternalStore } from "react";
import { Link } from "wouter";
import { type Relationship, relationshipSchema } from "../../../shared/confirm.ts";
import { cardsApi } from "../../data/cards.ts";
import { errorText } from "../../data/errors.ts";
import { queryKeys } from "../../data/keys.ts";
import { gapAfter, useT } from "../../i18n/index.tsx";
import { DateField, ErrorState, TextArea, TextField } from "../../ui/index.ts";

function subscribe(listener: () => void) {
	window.addEventListener("online", listener);
	window.addEventListener("offline", listener);
	return () => {
		window.removeEventListener("online", listener);
		window.removeEventListener("offline", listener);
	};
}
export function useOnline() {
	return useSyncExternalStore(subscribe, () => navigator.onLine);
}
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
export function QueryError({
	query,
}: {
	query: { error: Error | null; refetch: () => Promise<unknown> };
}) {
	const t = useT();
	const online = useOnline();
	return query.error ? (
		<ErrorState
			compact
			description={errorText(t, query.error)}
			onRetry={online ? () => void query.refetch() : undefined}
		/>
	) : null;
}

export function RelationshipFields({
	sharedOnly = false,
	introducerLink,
	value,
	onChange,
}: {
	sharedOnly?: boolean;
	introducerLink?: ReactNode;
	value: Relationship;
	onChange: (value: Relationship) => void;
}) {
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
			{!sharedOnly && (
				<>
					<TextField
						label={t("capture.introducer")}
						value={value.introducerText}
						maxLength={200}
						onValueChange={(introducerText) => onChange({ ...value, introducerText })}
					/>
					{introducerLink}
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

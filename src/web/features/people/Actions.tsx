import { useQueryClient } from "@tanstack/react-query";
import { CalendarDays, MessageCircle, Pencil } from "lucide-react";
import { useState } from "react";
import { Link, useLocation } from "wouter";
import { joinBilingual } from "../../../shared/bilingual.ts";
import { previewMergeLimit } from "../../../shared/merge-preview.ts";
import type { PersonDetail } from "../../../shared/model.ts";
import { mergeLimitMessage } from "../../data/errors.ts";
import { queryKeys } from "../../data/keys.ts";
import { peopleApi } from "../../data/people.ts";
import { joinSentences, useT } from "../../i18n/index.tsx";
import {
	Button,
	Card,
	Checkbox,
	Dialog,
	EmptyState,
	LoadMore,
	Menu,
	SearchInput,
	useConfirm,
	useToast,
} from "../../ui/index.ts";
import { Alert } from "../../ui/recoveryFocus.tsx";
import { StoppedGoogleContact } from "../admin/SendAgain.tsx";
import { Followup } from "./Editor.tsx";
import { FollowupLetter } from "./FollowupLetter.tsx";
import { PersonMergePreview } from "./MergeRole.tsx";
import {
	FileLink,
	Loading,
	Name,
	Portrait,
	Problem,
	useChange,
	useOnline,
	usePeople,
	usePerson,
} from "./shared.tsx";
import { laterRoleMergeLink, personUndoMessage } from "./Undo.tsx";

function Compare({ person, label }: { person: PersonDetail; label: string }) {
	const t = useT();
	return (
		<div className="min-w-0 space-y-2 text-sm">
			<h3 className="font-semibold text-brand-700">{label}</h3>
			<Portrait person={person} size={56} />
			<Name person={person} />
			{person.identities.map((role, i) => (
				<div key={role.id}>
					{t("people.role", { n: i + 1 })} ·{" "}
					{role.organization && joinBilingual(role.organization.name)}
					<p>{joinBilingual(role.department)}</p>
					{role.titles.map((title) => (
						<p key={title.id}>{joinBilingual(title.title)}</p>
					))}
				</div>
			))}
			{[...person.contacts, ...person.identities.flatMap((role) => role.contacts)].map(
				(contact) => (
					<p key={contact.id}>{contact.value || contact.valueLatin}</p>
				),
			)}
			<p>{t("people.cardCount", { n: person.cards.length })}</p>
		</div>
	);
}

function Merge({ person, close }: { person: PersonDetail; close: () => void }) {
	const t = useT();
	const online = useOnline();
	const [q, set] = useState("");
	const [target, choose] = useState("");
	const results = usePeople({ q, self: "include" }, !target);
	const other = usePerson(target);
	const limit = other.data && previewMergeLimit(person, other.data);
	const [, go] = useLocation();
	const client = useQueryClient();
	const merge = useChange(
		() => peopleApi.merge(person.id, target),
		(result, finish) => {
			client.removeQueries({ queryKey: queryKeys.person(result.mergedId) });
			finish(`/people/${result.keptId}`, () => {
				close();
				go(`/people/${result.mergedId}`);
			});
		},
	);
	const rows =
		results.data?.pages.flatMap((page) => page.items).filter((row) => row.id !== person.id) ?? [];
	return (
		<Dialog open title={t("people.merge")} onClose={close} dismissible={!merge.isPending}>
			<div className="space-y-4 [overflow-wrap:anywhere]">
				{target ? (
					other.data ? (
						<>
							<div className="grid grid-cols-2 gap-4">
								<Compare person={person} label={t("people.keep")} />
								<Compare person={other.data} label={t("people.move")} />
							</div>
							<PersonMergePreview kept={person} incoming={other.data} />
							<p className="text-sm text-ink-secondary">{t("people.mergeHelp")}</p>
							{limit ? (
								<p role="alert" className="text-danger-700">
									{mergeLimitMessage(t, limit)}
								</p>
							) : (
								<Problem error={merge.error} />
							)}
							<div className="flex flex-wrap gap-2">
								<Button variant="secondary" disabled={merge.isPending} onClick={() => choose("")}>
									{t("nav.back")}
								</Button>
								<Button
									disabled={!online || !!limit || other.data.id !== target}
									loading={merge.isPending}
									onClick={() => merge.mutate(undefined)}
								>
									{t("people.combine")}
								</Button>
							</div>
						</>
					) : (
						<Loading query={other} />
					)
				) : (
					<>
						<SearchInput label={t("nav.search")} defaultValue={q} maxLength={200} onSearch={set} />
						{!results.data || results.error ? (
							<Loading query={results} />
						) : (
							<>
								{!rows.length && !results.hasNextPage && (
									<EmptyState
										titleAs="h3"
										title={t("people.noResults")}
										action={
											<Button variant="secondary" onClick={close}>
												{t("common.close")}
											</Button>
										}
									/>
								)}
								{rows.map((row) => (
									<button
										className="flex min-h-11 w-full items-center gap-3 border-b border-hairline p-2 text-left hover:bg-surface-tint"
										type="button"
										key={row.id}
										onClick={() => choose(row.id)}
									>
										<Portrait person={row} />
										<span>
											<Name person={row} />
											{row.headline && joinBilingual(row.headline.organization)}
										</span>
									</button>
								))}
								<LoadMore
									autoLoad={false}
									hasMore={online && results.hasNextPage}
									loading={results.isFetchingNextPage}
									onLoadMore={() => void results.fetchNextPage()}
								/>
							</>
						)}
					</>
				)}
			</div>
		</Dialog>
	);
}

export function RedirectedPerson({ id, person }: { id: string; person: PersonDetail }) {
	const t = useT();
	const confirm = useConfirm();
	const online = useOnline();
	const toast = useToast();
	// A live refresh must not retarget an already displayed undo.
	const [mergeId] = useState(person.mergeId);
	const undo = useChange(peopleApi.unmerge, (result) => {
		if (
			result.fieldsErased ||
			result.keptTags ||
			result.keptRejections ||
			result.selfNotRestored ||
			result.noteNeedsReview ||
			result.googleContactDeleted ||
			result.keptLaterAdditions ||
			result.skippedCardLinks
		)
			toast.success(personUndoMessage(t, result), { durationMs: 12000 });
	});
	const blocked = laterRoleMergeLink(t, undo.error, person.id);
	return (
		<Card tinted className="space-y-4">
			<p>
				{t("people.merged")}{" "}
				<Link className="text-brand-700 underline" href={`/people/${person.id}`}>
					{joinBilingual(person.name) || person.nickname || t("people.unnamed")}
				</Link>
			</p>
			<StoppedGoogleContact person={person} merged />
			<Button
				loading={undo.isPending}
				disabled={!online || !mergeId}
				onClick={async () => {
					if (
						mergeId &&
						(await confirm({ title: t("people.undo"), description: t("people.undoPrompt") }))
					)
						undo.mutate({ mergedId: id, mergeId });
				}}
			>
				{t("people.undo")}
			</Button>
			{blocked ? <Alert actionError={undo.error}>{blocked}</Alert> : <Problem error={undo.error} />}
		</Card>
	);
}

export function Actions({ person }: { person: PersonDetail }) {
	const t = useT();
	const confirm = useConfirm();
	const online = useOnline();
	const toast = useToast();
	const [, go] = useLocation();
	const [dialog, show] = useState<"merge" | "follow" | "letter" | "delete" | null>(null);
	const [cards, setCards] = useState(false);
	const close = () => show(null);
	const action = useChange(
		(type: "archive" | "restore" | "contacted") => peopleApi.action(person.id, type),
		() => toast.success(t("people.saved")),
	);
	const remove = useChange(
		() => peopleApi.remove(person.id, cards),
		({ googleStopped }, finish) =>
			finish("/people", () => go("/people", { replace: true, state: { googleStopped } })),
	);
	const disabled = !online || action.isPending || remove.isPending;
	const archived = person.status === "archived";
	const label = t(archived ? "people.restore" : "people.archive");
	const deleteText = t("people.deletePrompt", {
		name: joinBilingual(person.name) || person.nickname || t("people.unnamed"),
	});
	return (
		<>
			<div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap sm:items-center">
				<Button
					size="sm"
					variant="primary"
					disabled={disabled}
					leadingIcon={Pencil}
					onClick={() => go(`/people/${person.id}/edit`)}
				>
					{t("people.edit")}
				</Button>
				<Button
					size="sm"
					variant="secondary"
					disabled={disabled}
					leadingIcon={MessageCircle}
					onClick={() => action.mutate("contacted")}
				>
					{t("people.today")}
				</Button>
				<Button
					size="sm"
					variant="secondary"
					disabled={disabled}
					leadingIcon={CalendarDays}
					onClick={() => show("follow")}
				>
					{t("people.setReminder")}
				</Button>
				<Menu
					className="max-sm:[&>button]:w-full sm:ml-auto [&>[role=menu]]:w-64"
					label={t("people.other")}
					items={[
						{
							id: "merge",
							label: t("people.merge"),
							disabled: disabled || archived,
							onSelect: () => show("merge"),
						},
						{
							id: "archive",
							label,
							disabled,
							onSelect: async () => {
								if (
									archived ||
									(await confirm({ title: label, description: t("people.archivePrompt") }))
								)
									action.mutate(archived ? "restore" : "archive");
							},
						},
						...(person.status === "active"
							? [
									{
										id: "letter",
										label: t("people.writeLetter"),
										onSelect: () => show("letter"),
									},
								]
							: []),
						{
							id: "delete",
							label: t("people.delete"),
							disabled,
							danger: true,
							onSelect: () => show("delete"),
						},
					]}
				/>
			</div>
			<FileLink href={peopleApi.vcard(person.id)}>{t("people.vcard")}</FileLink>
			<Problem error={action.error} />
			<Problem error={remove.error} />
			{dialog === "letter" && <FollowupLetter key={person.id} person={person} close={close} />}
			{dialog === "merge" && <Merge person={person} close={close} />}
			{dialog === "follow" && <Followup person={person} close={close} />}
			{dialog === "delete" && (
				<Dialog open title={t("people.delete")} onClose={close} description={deleteText}>
					<Checkbox checked={cards} label={t("people.deleteCards")} onCheckedChange={setCards} />
					<p className="mb-4 text-sm">{!cards && t("people.keepCards")}</p>
					<Button
						variant="danger"
						disabled={disabled}
						onClick={async () => {
							close();
							if (
								await confirm({
									title: t("people.delete"),
									description: joinSentences(
										deleteText,
										t(cards ? "people.deletingCards" : "people.keepCards"),
									),
									tone: "danger",
								})
							)
								remove.mutate(undefined);
						}}
					>
						{t("people.delete")}
					</Button>
				</Dialog>
			)}
		</>
	);
}

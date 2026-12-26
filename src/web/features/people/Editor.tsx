import { useQueryClient } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import { useEffect, useState } from "react";
import { Link, useLocation, useSearch } from "wouter";
import type { PersonEdit } from "../../../shared/edit.ts";
import type { PersonDetail } from "../../../shared/model.ts";
import { usePageHeader } from "../../app/PageHeader.tsx";
import type { RoutePageProps } from "../../app/routes.tsx";
import { ApiError } from "../../data/client.ts";
import { queryKeys } from "../../data/keys.ts";
import { peopleApi } from "../../data/people.ts";
import { useT } from "../../i18n/index.tsx";
import {
	Button,
	Card,
	DateField,
	Dialog,
	TextArea,
	TextField,
	useConfirm,
	useToast,
} from "../../ui/index.ts";
import { Contacts, FollowFields, Pair, RoleFields } from "./Fields.tsx";
import {
	changedFields,
	newRole,
	preserveTitles,
	snapshot,
	updateRole,
	validation,
} from "./model.ts";
import { Loading, Problem, useChange, useOnline, usePerson } from "./shared.tsx";

type Props = { person: PersonDetail | null; self: boolean; close?: () => void };
function EditorHeader({ title, back }: { title: string; back: () => void }) {
	usePageHeader({ title, back });
	useEffect(() => {
		window.scrollTo(0, 0);
	}, []);
	return null;
}

function Form({ person, self, close }: Props) {
	const t = useT();
	const [, go] = useLocation();
	const online = useOnline();
	const confirm = useConfirm();
	const toast = useToast();
	const client = useQueryClient();
	// Live refreshes may update the detail query while the owner types. Pin the whole base version.
	const [base, setBase] = useState(() => ({
		edit: snapshot(person, self),
		at: person?.updatedAt ?? null,
	}));
	const [edit, setEdit] = useState(base.edit);
	const [latest, setLatest] = useState<PersonDetail | null>(null);
	const [failure, setFailure] = useState<Error | null>(null);
	const [reading, setReading] = useState(false);
	const change = (patch: Partial<PersonEdit>) => setEdit({ ...edit, ...patch });
	const back = self ? "/me" : person ? `/people/${person.id}` : "/people";
	async function cancel() {
		if (base.edit !== edit && !(await confirm({ title: t("people.discard"), tone: "danger" })))
			return;
		go(back);
	}
	const title = t(self && !person ? "people.createMe" : person ? "people.edit" : "people.create");
	const save = useChange(
		async () => {
			try {
				return await peopleApi.save(person?.id ?? null, {
					baseUpdatedAt: base.at,
					edit: preserveTitles(base.edit, edit),
				});
			} catch (error) {
				if (error instanceof ApiError && error.code === "conflict" && person)
					await readLatest(person.id);
				throw error;
			}
		},
		(saved) => {
			client.setQueryData(queryKeys.person(saved.id), saved);
			toast.success(t("people.saved"));
			if (close) close();
			else go(saved.isSelf ? "/me" : `/people/${saved.id}`, { replace: true });
		},
	);
	async function readLatest(id: string) {
		setReading(true);
		try {
			setLatest(await peopleApi.person(id));
			setFailure(null);
		} catch (error) {
			if (error instanceof Error) setFailure(error);
		} finally {
			setReading(false);
		}
	}
	const problem = validation(base.edit, edit);
	const changed = latest ? changedFields(base.edit, snapshot(latest)) : [];
	const action = (
		<div className="space-y-2">
			{problem && (
				<p role="alert" className="text-sm text-danger-700">
					{t(problem)}
				</p>
			)}
			{save.error instanceof ApiError && save.error.code === "conflict" && person ? (
				<div
					role="alert"
					className="space-y-2 rounded-xl bg-warning-50 p-3 text-sm text-warning-700"
				>
					<p>
						{t("people.conflict")} {save.error.message}
					</p>
					{changed.length > 0 && (
						<p>
							{t("people.changes", {
								fields: changed.map((key) => t(`people.${key}`)).join(" / "),
							})}
						</p>
					)}
					{failure && <Problem error={failure} retry={() => void readLatest(person.id)} />}
					{latest &&
						(latest.id === person.id ? (
							<Button
								variant="secondary"
								size="sm"
								onClick={() => {
									const next = snapshot(latest);
									setEdit(next);
									setBase({ edit: next, at: latest.updatedAt });
									setLatest(null);
									save.reset();
								}}
							>
								{t("people.reload")}
							</Button>
						) : (
							<Link href={back}>
								{t("people.merged")} {latest.name.local || latest.name.latin}
							</Link>
						))}
				</div>
			) : (
				<Problem error={save.error} />
			)}
			<div className="flex flex-wrap justify-end gap-2">
				{!close && (
					<Button disabled={save.isPending} variant="ghost" onClick={cancel}>
						{t("common.cancel")}
					</Button>
				)}
				<Button
					type="submit"
					disabled={!online || !!problem || reading || !!latest}
					loading={save.isPending}
				>
					{t("people.save")}
				</Button>
			</div>
		</div>
	);
	return (
		<form
			className="mx-auto max-w-3xl space-y-4 [overflow-wrap:anywhere]"
			onSubmit={(event) => {
				event.preventDefault();
				if (!problem && !save.isPending && online && !latest) save.mutate(undefined);
			}}
		>
			{!close && <EditorHeader title={title} back={cancel} />}
			<fieldset disabled={save.isPending} className="min-w-0 space-y-4">
				{close ? (
					<FollowFields edit={edit} change={change} />
				) : (
					<>
						<Card className="grid gap-4">
							<Pair
								label={t("people.name")}
								value={edit.name}
								change={(name) => change({ name })}
							/>
							<div className="grid gap-3 md:grid-cols-2">
								<TextField
									label={t("people.reading")}
									maxLength={200}
									value={edit.reading}
									onValueChange={(reading) => change({ reading })}
								/>
								<TextField
									label={t("people.nickname")}
									maxLength={200}
									value={edit.nickname}
									onValueChange={(nickname) => change({ nickname })}
								/>
							</div>
						</Card>
						{edit.identities.map((role, i) => {
							const update = (value: typeof role | null) =>
								change({ identities: updateRole(edit.identities, i, value) });
							return (
								<RoleFields
									key={role.id ?? `role-${i}`}
									n={i + 1}
									role={role}
									patch={(patch) => update({ ...role, ...patch })}
									remove={() => update(null)}
								/>
							);
						})}
						<Button
							variant="secondary"
							leadingIcon={Plus}
							disabled={edit.identities.length >= 100}
							onClick={() =>
								change({ identities: [...edit.identities, newRole(!edit.identities.length)] })
							}
						>
							{t("people.newRole")}
						</Button>
						<Card>
							<Contacts
								label={t("people.contacts")}
								rows={edit.contacts}
								change={(contacts) => change({ contacts })}
							/>
						</Card>
						<Card className="grid gap-3">
							<TextArea
								label={t("people.note")}
								maxLength={20000}
								rows={4}
								value={edit.note}
								onValueChange={(note) => change({ note })}
							/>
							<DateField
								label={t("people.lastContactedDate")}
								value={edit.lastContactedDate ?? ""}
								onValueChange={(date) => change({ lastContactedDate: date || null })}
							/>
							<FollowFields edit={edit} change={change} />
						</Card>
					</>
				)}
			</fieldset>
			<div
				className={
					close
						? ""
						: "sticky bottom-16 z-10 border-t border-hairline bg-surface/95 py-3 md:bottom-0"
				}
			>
				{action}
			</div>
		</form>
	);
}

export function Followup({ person, close }: { person: PersonDetail; close: () => void }) {
	const t = useT();
	return (
		<Dialog open title={t("people.followup")} onClose={close}>
			<Form person={person} self={person.isSelf} close={close} />
		</Dialog>
	);
}

function LoadedEditor({ id, initial }: { id: string; initial: PersonDetail }) {
	const t = useT();
	const [person] = useState(initial);
	if (person.id !== id)
		return (
			<Link to={`/people/${id}`}>
				{t("people.merged")} {person.name.local || person.name.latin}
			</Link>
		);
	return <Form person={person} self={person.isSelf} />;
}

export default function Editor({ params }: RoutePageProps) {
	const id = params?.id;
	const self = new URLSearchParams(useSearch()).get("self") === "1";
	const person = usePerson(id ?? "");
	if (!id) return <Form key={String(self)} person={null} self={self} />;
	if (!person.data) return <Loading query={person} />;
	return <LoadedEditor key={id} id={id} initial={person.data} />;
}

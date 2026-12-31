import { useQueryClient } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useSearch } from "wouter";
import { z } from "zod";
import type { IdentityEdit, PersonEdit } from "../../../shared/edit.ts";
import { newId } from "../../../shared/ids.ts";
import { type PersonDetail, tagSchema } from "../../../shared/model.ts";
import { usePageHeader } from "../../app/PageHeader.tsx";
import type { RoutePageProps } from "../../app/routes.tsx";
import { ApiError } from "../../data/client.ts";
import { errorText } from "../../data/errors.ts";
import { queryKeys } from "../../data/keys.ts";
import { peopleApi } from "../../data/people.ts";
import { useT } from "../../i18n/index.tsx";
import {
	Button,
	Card,
	Checkbox,
	DateField,
	Dialog,
	TextArea,
	TextField,
	useConfirm,
	useToast,
} from "../../ui/index.ts";
import { Alert } from "../../ui/recoveryFocus.tsx";
import { LimitButton, TextLimitScope } from "../../ui/textLimits.tsx";
import { ContactMoves } from "./ContactMove.tsx";
import { Contacts, FollowFields, Pair, RoleFields, useRowRemovalFocus } from "./Fields.tsx";
import { changedFields, editorChecks, MAX_ROLES, newRole, snapshot, updateRole } from "./model.ts";
import { NamePartsNotice } from "./NameParts.tsx";
import { Loading, Problem, useChange, useOnline, usePerson } from "./shared.tsx";
import { EditorTags } from "./Tags.tsx";

type Props = { person: PersonDetail | null; self: boolean; close?: () => void };
function EditorHeader({ back }: { back: () => void }) {
	usePageHeader({ back });
	useEffect(() => {
		window.scrollTo(0, 0);
	}, []);
	return null;
}

/** Fetch the conflicting version without replacing the owner's edits. */
function useLatestPerson() {
	const [latest, setLatest] = useState<PersonDetail | null>(null);
	const [failure, setFailure] = useState<Error | null>(null);
	const [reading, setReading] = useState(false);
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

	return { latest, setLatest, failure, reading, readLatest };
}

const selectionConflict = z.object({
	reason: z.literal("selected_tag_changed"),
	tagId: z.string(),
	name: z.string(),
	stored: tagSchema.nullable(),
});

function changedSelection(error: unknown) {
	return error instanceof ApiError ? selectionConflict.safeParse(error.details).data : undefined;
}

function isSaveConflict(error: unknown): error is ApiError {
	return error instanceof ApiError && error.code === "conflict" && error.reason !== "tag_limit";
}

function usePersonEditor({ person, self, close }: Props) {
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
	const [clientKey] = useState(() => (person ? undefined : newId()));
	const { latest, setLatest, failure, reading, readLatest } = useLatestPerson();
	const change = useCallback((patch: Partial<PersonEdit>) => {
		setEdit((current) => ({ ...current, ...patch }));
	}, []);
	const changeRole = useCallback((index: number, value: IdentityEdit | null) => {
		setEdit((current) => ({
			...current,
			identities: updateRole(current.identities, index, value),
		}));
	}, []);
	const { validation, preserveTitles } = useMemo(() => editorChecks(base.edit), [base.edit]);
	const back = self ? "/me" : person ? `/people/${person.id}` : "/people";
	const save = useChange(
		async () => {
			try {
				return await peopleApi.save(person?.id ?? null, {
					clientKey,
					baseUpdatedAt: base.at,
					edit: preserveTitles(edit),
				});
			} catch (error) {
				const selection = changedSelection(error);
				if (selection) {
					const { tagId, stored } = selection;
					const tags = edit.tags.flatMap((tag) => {
						if (tag.selectedId !== tagId) return [tag];
						return stored ? [{ ...tag, name: stored.name, category: stored.category }] : [];
					});
					change({ tags });
					void client.invalidateQueries({ queryKey: queryKeys.tags });
				} else if (isSaveConflict(error) && person) await readLatest(person.id);
				throw error;
			}
		},
		(saved, finish) => {
			client.setQueryData(queryKeys.person(saved.id), saved);
			const href = saved.isSelf ? "/me" : `/people/${saved.id}`;
			finish(href, () => {
				toast.success(t("people.saved"));
				if (close) close();
				else go(href, { replace: true });
			});
		},
	);
	// The page header only needs a new back action when the discard decision changes.
	const dirty = base.edit !== edit;
	const cancel = useCallback(async () => {
		if (save.isPending) return;
		if (dirty && !(await confirm({ title: t("people.discard"), tone: "danger" }))) return;
		go(back);
	}, [back, confirm, dirty, go, save.isPending, t]);
	const problem = validation(edit);
	const changed = useMemo(
		() => (latest ? changedFields(base.edit, snapshot(latest)) : []),
		[base.edit, latest],
	);

	function reload(latest: PersonDetail) {
		const next = snapshot(latest);
		setEdit(next);
		setBase({ edit: next, at: latest.updatedAt });
		setLatest(null);
		save.reset();
	}
	return {
		person,
		close,
		edit,
		change,
		changeRole,
		back,
		cancel,
		online,
		save,
		problem,
		changed,
		latest,
		failure,
		reading,
		readLatest,
		reload,
	};
}

type PersonEditor = ReturnType<typeof usePersonEditor>;

function SaveConflict({ editor }: { editor: PersonEditor }) {
	const t = useT();
	const { save, person, changed, latest, readLatest, failure, back, reload } = editor;
	const selection = changedSelection(save.error);
	if (selection) {
		const { name: old, stored } = selection;
		return (
			<Alert as="p" actionError={save.error} className="text-sm text-warning-700">
				{stored
					? t("people.tagUpdated", {
							old,
							name: stored.name,
							category: t(`tagCategories.${stored.category}`),
						})
					: t("people.tagGone", { old })}
			</Alert>
		);
	}
	if (!isSaveConflict(save.error)) return <Problem error={save.error} />;
	if (!person) {
		const { personId } = save.error.details;
		if (save.error.reason !== "client_key_reused" || typeof personId !== "string")
			return <Problem error={save.error} />;
		return (
			<Alert
				actionError={save.error}
				className="space-y-2 rounded-xl bg-warning-50 p-3 text-sm text-warning-700"
			>
				<p>{errorText(t, save.error)}</p>
				<Link className="underline" href={`/people/${personId}`}>
					{t("people.openSaved")}
				</Link>
			</Alert>
		);
	}
	return (
		<Alert
			actionError={save.error}
			className="space-y-2 rounded-xl bg-warning-50 p-3 text-sm text-warning-700"
		>
			<p>{errorText(t, save.error, { conflict: "people.conflict" })}</p>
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
					<Button variant="secondary" size="sm" onClick={() => reload(latest)}>
						{t("people.reload")}
					</Button>
				) : (
					<Link href={back}>
						{t("people.merged")} {latest.name.local || latest.name.latin}
					</Link>
				))}
		</Alert>
	);
}

function EditorActions({ editor }: { editor: PersonEditor }) {
	const t = useT();
	const { problem, close, save, online, reading, latest, cancel } = editor;
	return (
		<div className="space-y-2">
			{problem && (
				<p role="alert" className="text-sm text-danger-700">
					{t(problem)}
				</p>
			)}
			<SaveConflict editor={editor} />
			<div className="flex flex-wrap justify-end gap-2">
				{!close && (
					<Button disabled={save.isPending} variant="ghost" onClick={cancel}>
						{t("common.cancel")}
					</Button>
				)}
				<LimitButton
					type="submit"
					disabled={!online || !!problem || reading || !!latest}
					loading={save.isPending}
				>
					{t("people.save")}
				</LimitButton>
			</div>
		</div>
	);
}

type FieldProps = Pick<PersonEditor, "edit" | "change">;

function NameFields({ edit, change }: FieldProps) {
	const t = useT();
	return (
		<Card className="grid gap-4">
			<Checkbox
				label={t("people.isSelf")}
				checked={edit.isSelf}
				onCheckedChange={(isSelf) => change({ isSelf })}
			/>
			<Pair label={t("people.name")} value={edit.name} change={(name) => change({ name })} />
			<fieldset className="min-w-0 space-y-2">
				<legend className="text-sm font-medium">{t("people.nameParts")}</legend>
				<div className="grid gap-3 md:grid-cols-2">
					{(
						[
							["familyName", "local", "familyLocal"],
							["givenName", "local", "givenLocal"],
							["familyName", "latin", "familyLatin"],
							["givenName", "latin", "givenLatin"],
						] as const
					).map(([field, script, label]) => (
						<TextField
							key={label}
							label={t(`people.${label}`)}
							maxLength={500}
							value={edit[field][script]}
							onValueChange={(value) => change({ [field]: { ...edit[field], [script]: value } })}
						/>
					))}
				</div>
				<NamePartsNotice person={edit} preview />
			</fieldset>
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
	);
}

const EditorRoles = memo(function EditorRoles({
	roles,
	change,
	changeRole,
}: Pick<PersonEditor, "change" | "changeRole"> & { roles: IdentityEdit[] }) {
	const t = useT();
	const { add, removed } = useRowRemovalFocus(roles.length);
	const update = useCallback(
		(index: number, value: IdentityEdit | null) => {
			if (value === null) removed.current = index;
			changeRole(index, value);
		},
		[changeRole, removed],
	);
	return (
		<>
			{roles.map((role, index) => (
				<RoleFields key={role.id ?? `role-${index}`} index={index} role={role} update={update} />
			))}
			<Button
				ref={add}
				variant="secondary"
				leadingIcon={Plus}
				disabled={roles.length >= MAX_ROLES}
				onClick={() => change({ identities: [...roles, newRole(!roles.length)] })}
			>
				{t("people.newRole")}
			</Button>
		</>
	);
});

const PersonalContacts = memo(function PersonalContacts({
	rows,
	change,
}: Pick<PersonEditor, "change"> & { rows: PersonEdit["contacts"] }) {
	const t = useT();
	return (
		<Card>
			<Contacts
				label={t("people.contacts")}
				rows={rows}
				change={(contacts) => change({ contacts })}
			/>
		</Card>
	);
});

function PersonFields({ edit, change, changeRole }: FieldProps & Pick<PersonEditor, "changeRole">) {
	const t = useT();
	return (
		<>
			<NameFields edit={edit} change={change} />
			<ContactMoves edit={edit} change={change}>
				<EditorRoles roles={edit.identities} change={change} changeRole={changeRole} />
				<PersonalContacts rows={edit.contacts} change={change} />
			</ContactMoves>
			<EditorTags tags={edit.tags} change={change} />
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
	);
}

/** Leave room for a single-line field and its focus outline between the sticky controls. */
const MIN_FIELD_SPACE = 64;

/** The nav includes the safe area. Validation and conflict messages can resize the save bar. */
function useEditorScrollPadding(error: Error | null) {
	const actions = useRef<HTMLDivElement>(null);
	useLayoutEffect(() => {
		const bar = actions.current;
		if (!bar) return;
		const nav = document.querySelector("nav[data-app-chrome]");
		const headers = document.querySelectorAll("header[data-app-chrome]");
		const style = document.documentElement.style;
		const measure = () => {
			const top = Math.max(
				0,
				...Array.from(headers, (header) => header.getBoundingClientRect().height),
			);
			const bottom = nav?.getBoundingClientRect().height ?? 0;
			const height = bar.getBoundingClientRect().height;
			const viewport = window.visualViewport?.height ?? window.innerHeight;
			const sticky = viewport - top - bottom - height >= MIN_FIELD_SPACE;
			// When the actions scroll with the form, only the navigation covers fields below.
			bar.style.position = sticky ? "" : "static";
			style.setProperty("--editor-header", `${top}px`);
			style.setProperty("--editor-nav", `${bottom}px`);
			style.setProperty("--editor-actions", `${sticky ? height : 0}px`);
			const field = document.activeElement;
			if (field && bar.closest("form")?.contains(field) && (!sticky || !bar.contains(field)))
				field.scrollIntoView({ block: "nearest" });
			return sticky;
		};
		const observer = new ResizeObserver(measure);
		for (const element of [bar, nav, ...headers]) {
			if (element) observer.observe(element, { box: "border-box" });
		}
		window.addEventListener("resize", measure);
		window.visualViewport?.addEventListener("resize", measure);
		const sticky = measure();
		// Disabling Save can leave focus on the body. Show a newly inline error in that case.
		if (error && !sticky && document.activeElement === document.body)
			bar.scrollIntoView({ block: "start" });
		return () => {
			observer.disconnect();
			window.removeEventListener("resize", measure);
			window.visualViewport?.removeEventListener("resize", measure);
			style.removeProperty("--editor-header");
			style.removeProperty("--editor-nav");
			style.removeProperty("--editor-actions");
		};
	}, [error]);
	return actions;
}

function Form(props: Props) {
	const t = useT();
	const editor = usePersonEditor(props);
	const actions = useEditorScrollPadding(editor.save.error);
	const { edit, change, save, cancel, problem, online, latest, close } = editor;
	const content = (
		<form
			className="mx-auto max-w-3xl space-y-4 [overflow-wrap:anywhere]"
			onSubmit={(event) => {
				event.preventDefault();
				if (!problem && !save.isPending && online && !latest) save.mutate(undefined);
			}}
		>
			{!close && <EditorHeader back={cancel} />}
			<fieldset disabled={save.isPending} className="min-w-0 space-y-4">
				{close ? (
					<FollowFields edit={edit} change={change} />
				) : (
					<PersonFields edit={edit} change={change} changeRole={editor.changeRole} />
				)}
			</fieldset>
			<div
				ref={close ? undefined : actions}
				className={
					close
						? ""
						: "sticky bottom-[var(--editor-nav)] z-10 border-t border-hairline bg-surface py-3"
				}
			>
				<EditorActions editor={editor} />
			</div>
		</form>
	);
	const form = <TextLimitScope>{content}</TextLimitScope>;
	return close ? (
		<Dialog open title={t("people.setReminder")} onClose={close} dismissible={!save.isPending}>
			{form}
		</Dialog>
	) : (
		form
	);
}

export function Followup({ person, close }: { person: PersonDetail; close: () => void }) {
	return <Form person={person} self={person.isSelf} close={close} />;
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

import { useState } from "react";
import { Link, useLocation, useSearch } from "wouter";
import { joinBilingual } from "../../../shared/bilingual.ts";
import type { Identity, PersonDetail } from "../../../shared/model.ts";
import { planRoleMoves } from "../../../shared/review.ts";
import { ApiError } from "../../data/client.ts";
import { errorText } from "../../data/errors.ts";
import { peopleApi } from "../../data/people.ts";
import { type TranslateFn, useT } from "../../i18n/index.tsx";
import { Button, Card, Dialog, Select, useConfirm } from "../../ui/index.ts";
import { Alert } from "../../ui/recoveryFocus.tsx";
import { Problem, useChange, useOnline } from "./shared.tsx";

function label(t: TranslateFn, role: Identity, index: number) {
	return [
		t("people.role", { n: index + 1 }),
		role.organization && joinBilingual(role.organization.name),
		joinBilingual(role.department),
		...role.titles.map((row) => joinBilingual(row.title)),
		t(role.isCurrent ? "people.current" : "people.past"),
		role.startDate,
		role.endDate,
	]
		.filter(Boolean)
		.join(" · ");
}

export function PersonMergePreview({
	kept,
	incoming,
}: {
	kept: PersonDetail;
	incoming: PersonDetail;
}) {
	const t = useT();
	const cleared =
		(incoming.introducerCounts?.[kept.id] ?? 0) + (kept.introducerCounts?.[incoming.id] ?? 0);
	const moves = planRoleMoves(kept.identities, incoming.identities);
	return (
		<div className="space-y-2 text-sm wrap-anywhere">
			{incoming.identities.map((role, i) => {
				const move = moves.find((row) => row.id === role.id);
				return (
					<p key={role.id}>
						<strong>{label(t, role, i)}</strong>
						{" · "}
						{move?.combineWith
							? t("people.combineRole", {
									n: kept.identities.findIndex((r) => r.id === move.combineWith) + 1,
								})
							: t(move?.askAbout.length ? "people.askRole" : "people.moveRole")}
					</p>
				);
			})}
			{cleared > 0 && <p className="font-medium">{t("people.removeIntroducer", { n: cleared })}</p>}
		</div>
	);
}

export function ReviewRoles({
	person,
	ids,
	separate,
}: {
	person: PersonDetail;
	ids: [string, string];
	separate: () => void;
}) {
	const t = useT();
	const [preview, setPreview] = useState<PersonDetail | null>(null);
	const [first, second] = ids.map((id) => person.identities.find((row) => row.id === id));
	if (!first || !second) return <p>{t("overview.missing")}</p>;
	return (
		<div className="space-y-3 wrap-anywhere">
			{[first, second].map((role) => (
				<div key={role.id} className="rounded-xl bg-surface-subtle p-3">
					<p>{label(t, role, person.identities.indexOf(role))}</p>
					{role.contacts.map((row) => (
						<p className="text-sm" key={row.id}>
							{[row.value, row.valueLatin, row.extension].filter(Boolean).join(" · ")}
						</p>
					))}
				</div>
			))}
			<div className="flex flex-wrap gap-2">
				<Button onClick={() => setPreview(person)}>{t("people.mergeRole")}</Button>
				<Button variant="secondary" onClick={separate}>
					{t("overview.keepSeparate")}
				</Button>
			</div>
			{preview && (
				<MergeRole
					person={preview}
					role={second}
					initialChoice={first.id}
					close={() => setPreview(null)}
				/>
			)}
		</div>
	);
}

function Preview({ person, role, kept }: { person: PersonDetail; role: Identity; kept: Identity }) {
	const t = useT();
	return (
		<div className="space-y-3 text-sm">
			{role.organization && kept.organization && role.organization.id !== kept.organization.id && (
				<p className="rounded-lg bg-surface-tint p-3 font-medium">
					{t("people.differentOrgs", { name: joinBilingual(kept.organization.name) })}
				</p>
			)}
			{role.organization && !kept.organization && (
				<p className="rounded-lg bg-surface-tint p-3 font-medium">
					{t("people.takesOrg", { name: joinBilingual(role.organization.name) })}
				</p>
			)}
			<dl className="space-y-2 rounded-lg border border-hairline p-3">
				<div>
					<dt className="font-semibold">
						{t("people.title")} · {role.titles.length}
					</dt>
					{role.titles.map((row) => (
						<dd key={row.id}>
							{joinBilingual(row.title)} · {t(row.isCurrent ? "people.current" : "people.past")}
						</dd>
					))}
				</div>
				<div>
					<dt className="font-semibold">
						{t("people.roleContacts")} · {role.contacts.length}
					</dt>
					{role.contacts.map((row) => (
						<dd key={row.id}>
							{t(`people.contact.${row.kind}`)} ·{" "}
							{[row.value, row.valueLatin].filter(Boolean).join(" / ")}{" "}
							{row.extension && `${t("people.extension")} ${row.extension}`}
						</dd>
					))}
				</div>
				<div>
					<dt className="font-semibold">
						{t("people.cards")} · {role.cardIds.length}
					</dt>
					{role.cardIds.map((id, i) => {
						const card = person.cards.find((row) => row.id === id);
						return (
							<dd key={id}>
								{[t("people.card", { n: i + 1 }), card?.receivedDate, card?.occasion]
									.filter(Boolean)
									.join(" · ")}
							</dd>
						);
					})}
				</div>
			</dl>
			<p className="text-ink-secondary">{t("people.rolePreview")}</p>
		</div>
	);
}

export function MergeRole({
	person,
	role: source,
	initialChoice,
	close,
}: {
	person: PersonDetail;
	role: Identity;
	initialChoice?: string;
	close: () => void;
}) {
	const t = useT();
	const online = useOnline();
	const [, go] = useLocation();
	const params = new URLSearchParams(useSearch());
	const [choice, choose] = useState(initialChoice ?? "");
	const kept = person.identities.find((row) => row.id === choice);
	const movingId = initialChoice && choice === source.id ? initialChoice : source.id;
	const role = person.identities.find((row) => row.id === movingId) ?? source;
	const merge = useChange(
		() => peopleApi.mergeRoles(person.id, choice, role.id, person.updatedAt),
		(result, finish) => {
			params.set("mergedRole", result.mergedId);
			if (result.mergeId) params.set("mergeId", result.mergeId);
			params.delete("mergeOrg");
			if (result.organizationMerge) params.set("mergeOrg", result.organizationMerge.keptId);
			const href = `/people/${person.id}?${params}`;
			finish(href, () => {
				close();
				go(href);
			});
		},
	);
	return (
		<Dialog
			open
			onClose={close}
			title={t("people.mergeRole")}
			dismissible={!merge.isPending}
			footer={
				<>
					<Button variant="secondary" disabled={merge.isPending} onClick={close}>
						{t("common.cancel")}
					</Button>
					<Button
						disabled={!kept || !online}
						loading={merge.isPending}
						onClick={() => merge.mutate(undefined)}
					>
						{t("people.combine")}
					</Button>
				</>
			}
		>
			<div className="space-y-4 [overflow-wrap:anywhere]">
				<div>
					<p className="text-sm font-medium text-ink-secondary">{t("people.movingRole")}</p>
					<p>{label(t, role, person.identities.indexOf(role))}</p>
				</div>
				<Select
					label={t("people.keepRole")}
					placeholder={t("people.chooseRole")}
					value={choice}
					disabled={merge.isPending}
					onValueChange={(id) => {
						choose(id);
						merge.reset();
					}}
					options={person.identities.flatMap((row, i) =>
						(
							initialChoice
								? row.id !== source.id && row.id !== initialChoice
								: row.id === source.id
						)
							? []
							: [{ value: row.id, label: label(t, row, i) }],
					)}
				/>
				{kept && <Preview person={person} role={role} kept={kept} />}
				{merge.error instanceof ApiError &&
				(merge.error.code === "conflict" || merge.error.reason === "role_limit") ? (
					<p role="alert" className="text-danger-700">
						{errorText(t, merge.error, { conflict: "people.roleConflict" })}
					</p>
				) : (
					<Problem error={merge.error} />
				)}
			</div>
		</Dialog>
	);
}

export function RoleMergeNotice({ person }: { person: PersonDetail }) {
	const t = useT();
	const online = useOnline();
	const confirm = useConfirm();
	const [, go] = useLocation();
	const params = new URLSearchParams(useSearch());
	const mergedId = params.get("mergedRole") ?? "";
	const org = params.get("mergeOrg");
	const mergeId = params.get("mergeId") ?? "";
	const undo = useChange(
		(baseUpdatedAt: string) =>
			peopleApi.undoMergeRoles(person.id, mergedId, baseUpdatedAt, mergeId),
		(_, finish) => {
			params.delete("mergedRole");
			params.delete("mergeId");
			params.delete("mergeOrg");
			const href = `/people/${person.id}${params.size ? `?${params}` : ""}`;
			finish(href, () => go(href, { replace: true }));
		},
	);
	if (!mergedId || !mergeId || person.identities.some((row) => row.id === mergedId)) return null;
	return (
		<Card tinted className="space-y-2">
			<p role="status">{t("people.rolesMerged")}</p>
			<div className="flex flex-wrap items-center gap-3">
				<Button
					loading={undo.isPending}
					disabled={!online}
					onClick={async () => {
						if (await confirm({ title: t("people.undo"), description: t("people.undoRolePrompt") }))
							undo.mutate(person.updatedAt);
					}}
				>
					{t("people.undo")}
				</Button>
				{org && person.identities.some((row) => row.organization?.id === org) && (
					<Link className="text-brand-700 underline" to={`/organizations/${org}`}>
						{t("overview.mergeOrg")}
					</Link>
				)}
			</div>
			{undo.error instanceof ApiError && undo.error.code === "conflict" ? (
				<Alert as="p" actionError={undo.error} className="text-danger-700">
					{errorText(t, undo.error, { conflict: "people.undoRoleConflict" })}
				</Alert>
			) : (
				<Problem error={undo.error} />
			)}
		</Card>
	);
}

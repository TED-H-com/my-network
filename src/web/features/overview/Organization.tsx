import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Link, useLocation } from "wouter";
import { joinBilingual } from "../../../shared/bilingual.ts";
import type { OrganizationDetail, OrganizationSummary } from "../../../shared/model.ts";
import { usePageHeader } from "../../app/PageHeader.tsx";
import type { RoutePageProps } from "../../app/routes.tsx";
import { ApiError } from "../../data/client.ts";
import { queryKeys } from "../../data/keys.ts";
import { overviewApi, useChange } from "../../data/overview.ts";
import { useT } from "../../i18n/index.tsx";
import {
	Badge,
	BilingualText,
	Button,
	Card,
	EmptyState,
	SearchInput,
	SectionHeader,
	useConfirm,
	useToast,
} from "../../ui/index.ts";
import { OrganizationForm, OrgResults } from "./Organizations.tsx";
import { linkStyle, PersonLink, Problem, Status, useOnline } from "./Shared.tsx";

function Members({ org }: { org: OrganizationDetail }) {
	const t = useT();
	return (
		<div className="space-y-4">
			{org.members.length === 0 && (
				<EmptyState
					title={t("overview.noMembers")}
					action={
						<Link href="/people" className={linkStyle}>
							{t("nav.people")}
						</Link>
					}
				/>
			)}
			{[true, false].map((current) => {
				const members = org.members.filter((member) => member.isCurrent === current);
				return (
					members.length > 0 && (
						<Card as="section" padding="sm" key={String(current)}>
							<SectionHeader
								title={t(current ? "overview.current" : "overview.past")}
								count={members.length}
							/>
							{members.map((member) => (
								<PersonLink member key={member.identityId} person={member.person}>
									<span className="block">{joinBilingual(member.department)}</span>
									{member.titles.map((title) => (
										<span key={title.id} className="block">
											{joinBilingual(title.title)}{" "}
											{current && !title.isCurrent && <Badge>{t("overview.past")}</Badge>}
										</span>
									))}
								</PersonLink>
							))}
						</Card>
					)
				);
			})}
		</div>
	);
}

function Merge({ org, close }: { org: OrganizationDetail; close: () => void }) {
	const t = useT();
	const [q, search] = useState("");
	const confirm = useConfirm();
	const [, navigate] = useLocation();
	const online = useOnline();
	const merge = useChange(
		(other: OrganizationSummary) => overviewApi.mergeOrganization(org.id, other.id),
		(result) => {
			close();
			navigate(`/organizations/${result.mergedId}`);
		},
	);
	return (
		<fieldset disabled={merge.isPending || !online} className="min-w-0 space-y-3">
			<SectionHeader
				title={t("overview.mergeOrg")}
				action={
					<Button variant="ghost" onClick={close}>
						{t("common.cancel")}
					</Button>
				}
			/>
			<SearchInput
				maxLength={200}
				label={t("overview.orgSearch")}
				placeholder={t("overview.orgSearch")}
				onSearch={search}
			/>
			<Problem error={merge.error} />
			<OrgResults
				filters={{ q }}
				exclude={org.id}
				pick={async (other) => {
					if (
						await confirm({
							title: t("overview.mergeOrg"),
							description: (
								<span className="wrap-anywhere">
									{t("overview.orgHelp", {
										kept: joinBilingual(org.name),
										other: joinBilingual(other.name),
									})}
								</span>
							),
							confirmLabel: t("overview.merge"),
						})
					)
						merge.mutate(other);
				}}
			/>
		</fieldset>
	);
}

function MergeNotice({ id, org }: { id: string; org: OrganizationDetail }) {
	const t = useT();
	const online = useOnline();
	const toast = useToast();
	const [mergeId] = useState(org.mergeId);
	const name = joinBilingual(org.name);
	const undo = useChange(overviewApi.unmergeOrganization, () =>
		toast.success(t("overview.undone")),
	);
	const reason = undo.error instanceof ApiError ? undo.error.reason : null;
	const errors: Record<string, string> = {
		organization_merged_again: t("overview.undoLaterOrganization"),
		organization_role_changed: t("overview.undoChangedRole"),
		organization_name_required: t("overview.undoNameRequired"),
		organization_assignments_unknown: t("overview.undoAssignmentsUnknown"),
	};
	const description = reason ? errors[reason] : undefined;
	return (
		<Card tinted className="space-y-3">
			<p>{t("overview.absorbed", { name })}</p>
			<Problem error={undo.error} description={description} />
			<Button
				disabled={!online || !mergeId}
				loading={undo.isPending}
				onClick={() => mergeId && undo.mutate({ id, mergeId })}
			>
				{t("overview.undo")}
			</Button>
		</Card>
	);
}

function Detail({ id }: { id: string }) {
	const t = useT();
	const confirm = useConfirm();
	const online = useOnline();
	const [, navigate] = useLocation();
	const [mode, setMode] = useState<"view" | "edit" | "merge">("view");
	const close = () => setMode("view");
	const query = useQuery({
		queryKey: queryKeys.organization(id),
		queryFn: () => overviewApi.organization(id),
	});
	const org = query.data;
	const remove = useChange(overviewApi.deleteOrganization, () => navigate("/organizations"));
	if (!org) return <Status query={query} />;
	const name = joinBilingual(org.name);
	return (
		<div className="space-y-4 wrap-anywhere">
			<Status query={query} />
			{id !== org.id && <MergeNotice id={id} org={org} />}
			<div className="grid items-start gap-5 lg:grid-cols-2">
				<Card className="space-y-4">
					{mode === "edit" ? (
						<OrganizationForm
							org={org}
							close={close}
							reload={async () => {
								if ((await query.refetch()).isSuccess) close();
							}}
						/>
					) : (
						<>
							<BilingualText value={org.name} size="lg" />
							<Badge tone="brand">{t(`overview.org.${org.kind}`)}</Badge>
							{org.website && <p className="text-sm">{org.website}</p>}
							{org.note && (
								<p className="whitespace-pre-wrap text-sm text-ink-secondary">{org.note}</p>
							)}
							{mode === "merge" ? (
								<Merge org={org} close={close} />
							) : id !== org.id ? (
								<Link className={linkStyle} href={`/organizations/${org.id}`}>
									{t("nav.organizationDetail")}
								</Link>
							) : (
								<div className="flex flex-wrap gap-2">
									<Button disabled={remove.isPending} onClick={() => setMode("edit")}>
										{t("overview.edit")}
									</Button>
									<Button
										disabled={!online || remove.isPending}
										variant="secondary"
										onClick={() => setMode("merge")}
									>
										{t("overview.mergeOrg")}
									</Button>
									{org.members.length === 0 && (
										<Button
											variant="danger"
											disabled={!online}
											loading={remove.isPending}
											onClick={async () => {
												if (
													await confirm({
														tone: "danger",
														title: t("overview.delete"),
														description: (
															<span className="wrap-anywhere">
																{t("overview.deleteOrg", { name })}
															</span>
														),
														confirmLabel: t("overview.delete"),
													})
												)
													remove.mutate(org.id);
											}}
										>
											{t("overview.delete")}
										</Button>
									)}
								</div>
							)}
							<Problem error={remove.error} reload={() => query.refetch()} />
						</>
					)}
				</Card>
				<Members org={org} />
			</div>
		</div>
	);
}

export default function Organization({ params }: RoutePageProps) {
	const t = useT();
	usePageHeader({ title: t("nav.organizationDetail"), back: "/organizations" });
	return <Detail key={params?.id} id={params?.id ?? ""} />;
}

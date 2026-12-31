import { useQueryClient } from "@tanstack/react-query";
import { Building2, Plus } from "lucide-react";
import { useState } from "react";
import { useLocation, useSearch } from "wouter";
import {
	type OrganizationsQuery,
	organizationSaveSchema,
	organizationsQuerySchema,
} from "../../../shared/api.ts";
import { isEmptyBilingual } from "../../../shared/bilingual.ts";
import type { OrganizationDetail, OrganizationSummary } from "../../../shared/model.ts";
import { ORG_KINDS, type OrgKind } from "../../../shared/vocab.ts";
import { usePageHeader } from "../../app/PageHeader.tsx";
import { useListPlace } from "../../app/ResumePlace.tsx";
import { queryKeys } from "../../data/keys.ts";
import { overviewApi, useChange, useOrganizations } from "../../data/overview.ts";
import { organizationFilters, organizationParams, resumeEnabled } from "../../data/place.ts";
import { useT } from "../../i18n/index.tsx";
import {
	Badge,
	BilingualField,
	BilingualText,
	Button,
	Card,
	EmptyState,
	ListRow,
	SearchInput,
	SectionHeader,
	Select,
	TextArea,
	TextField,
} from "../../ui/index.ts";
import { LimitButton, TextLimitScope } from "../../ui/textLimits.tsx";
import { NameGroups, useGroupJump } from "../NameGroups.tsx";
import { orgForm, validName } from "./logic.ts";
import { More, Problem, Status, useOnline } from "./Shared.tsx";

function Kind({
	value,
	onChange,
	all = false,
}: {
	value: OrgKind | undefined;
	onChange: (kind: OrgKind | undefined) => void;
	all?: boolean;
}) {
	const t = useT();
	return (
		<Select
			label={t("overview.orgKind")}
			value={value ?? ""}
			placeholder={all ? t("overview.all") : undefined}
			onValueChange={(next) => onChange(ORG_KINDS.find((kind) => kind === next))}
			options={ORG_KINDS.map((kind) => ({ value: kind, label: t(`overview.org.${kind}`) }))}
		/>
	);
}

export function OrganizationForm({
	org,
	close,
	reload,
}: {
	org?: OrganizationDetail;
	close: () => void;
	reload?: () => unknown;
}) {
	const t = useT();
	const [, navigate] = useLocation();
	const online = useOnline();
	const [form, set] = useState(() => orgForm(org));
	const [attempt, setAttempt] = useState(false);
	const client = useQueryClient();
	const save = useChange(
		(input: typeof form) => overviewApi.saveOrganization(org?.id, input),
		(result, _, finish) => {
			client.setQueryData(queryKeys.organization(result.id), result);
			const href = `/organizations/${result.id}`;
			finish(href, () => {
				close();
				if (!org) navigate(href);
			});
		},
	);
	return (
		<form
			onSubmit={(event) => {
				event.preventDefault();
				setAttempt(true);
				if (validName(form) && online && !save.isPending) save.mutate(form);
			}}
		>
			<TextLimitScope>
				<fieldset disabled={save.isPending} className="min-w-0 space-y-4">
					<BilingualField
						required
						label={t("overview.orgName")}
						localPlaceholder=""
						latinPlaceholder=""
						maxLength={organizationSaveSchema.shape.name.shape.local.maxLength ?? undefined}
						value={form.name}
						onChange={(name) => set({ ...form, name })}
						error={
							(attempt || form.name.local || form.name.latin) && isEmptyBilingual(form.name)
								? t("overview.nameLimit")
								: undefined
						}
					/>
					<Kind value={form.kind} onChange={(kind) => kind && set({ ...form, kind })} />
					<TextField
						label={t("overview.website")}
						maxLength={500}
						value={form.website}
						onValueChange={(website) => set({ ...form, website })}
					/>
					<TextArea
						label={t("overview.note")}
						maxLength={4000}
						value={form.note}
						onValueChange={(note) => set({ ...form, note })}
					/>
					<Problem error={save.error} reload={reload} />
					<div className="flex flex-wrap justify-end gap-2">
						<Button disabled={save.isPending} variant="ghost" onClick={close}>
							{t("common.cancel")}
						</Button>
						<LimitButton type="submit" loading={save.isPending} disabled={!online}>
							{t("overview.save")}
						</LimitButton>
					</div>
				</fieldset>
			</TextLimitScope>
		</form>
	);
}

export function OrgResults({
	filters,
	exclude,
	pick,
}: {
	filters: Partial<OrganizationsQuery>;
	exclude?: string;
	pick?: (item: OrganizationSummary) => void;
}) {
	const t = useT();
	const jump = useGroupJump();
	const query = useOrganizations({ ...filters, from: jump.from });
	useListPlace(query, query.data?.pages.length);
	const items = query.data?.pages
		.flatMap((page) => page.items)
		.filter((item) => item.id !== exclude);
	return (
		<div className="min-w-0">
			{jump.restart}
			<Status query={query} />
			{items && (
				<>
					<SectionHeader
						title={t("nav.organizations")}
						count={exclude ? undefined : query.data?.pages[0]?.total}
					/>
					{items.length === 0 ? (
						<EmptyState titleAs="h3" icon={Building2} title={t("overview.noOrg")} />
					) : (
						<NameGroups groups={query.data?.pages[0]?.groups} jump={jump} items={items} level="h3">
							{(members) => (
								<Card padding="none" className="divide-y divide-hairline">
									{members.map((item) => (
										<ListRow
											placeId={pick ? undefined : item.id}
											key={item.id}
											href={pick ? undefined : `/organizations/${item.id}`}
											onClick={pick ? () => pick(item) : undefined}
											title={
												<BilingualText
													value={item.name}
													className="whitespace-normal wrap-anywhere"
												/>
											}
											subtitle={<Badge>{t(`overview.org.${item.kind}`)}</Badge>}
											trailing={t(
												item.personCount === 1 ? "overview.onePerson" : "overview.count",
												{
													count: item.personCount,
												},
											)}
										/>
									))}
								</Card>
							)}
						</NameGroups>
					)}
					<More query={query} />
				</>
			)}
		</div>
	);
}

export default function Organizations() {
	const t = useT();
	usePageHeader({ title: t("nav.organizations") });
	const [q, search] = useState("");
	const [, go] = useLocation();
	const searchParams = useSearch();
	const [local, setLocal] = useState(() => organizationFilters(""));
	const remember = resumeEnabled();
	const { kind, sort } = remember ? organizationFilters(searchParams) : local;
	function change(next: typeof local) {
		setLocal(next);
		if (remember) {
			const params = organizationParams(next);
			go(params.size ? `/organizations?${params}` : "/organizations", { replace: true });
		}
	}
	const [creating, create] = useState(false);
	return (
		<div className="grid items-start gap-5 lg:grid-cols-[19rem_minmax(0,1fr)]">
			<div className="space-y-4">
				<SearchInput
					label={t("overview.orgSearch")}
					placeholder={t("overview.orgSearch")}
					maxLength={200}
					onSearch={search}
				/>
				<div className="grid grid-cols-2 gap-3 lg:grid-cols-1">
					<Kind all value={kind} onChange={(kind) => change({ kind, sort })} />
					<Select
						label={t("overview.sort")}
						value={sort}
						onValueChange={(value) =>
							change({ kind, sort: organizationsQuerySchema.shape.sort.parse(value) })
						}
						options={organizationsQuerySchema.shape.sort
							.removeDefault()
							.options.map((value) => ({ value, label: t(`overview.order.${value}`) }))}
					/>
				</div>
				{creating ? (
					<Card padding="sm">
						<OrganizationForm close={() => create(false)} />
					</Card>
				) : (
					<Button fullWidth leadingIcon={Plus} onClick={() => create(true)}>
						{t("overview.addOrg")}
					</Button>
				)}
			</div>
			<OrgResults key={JSON.stringify([q, kind, sort])} filters={{ q, kind, sort }} />
		</div>
	);
}

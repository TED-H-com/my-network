import { useInfiniteQuery } from "@tanstack/react-query";
import { Plus, Trash2 } from "lucide-react";
import { memo, useRef, useState } from "react";
import { type Bilingual, isEmptyBilingual } from "../../../shared/bilingual.ts";
import {
	type ContactEdit,
	contactEditSchema,
	type IdentityEdit,
	type PersonEdit,
	personEditSchema,
} from "../../../shared/edit.ts";
import { isTaxId, taxIdContact } from "../../../shared/tax-id.ts";
import { ORG_KINDS, PHONE_KINDS } from "../../../shared/vocab.ts";
import { queryKeys } from "../../data/keys.ts";
import { peopleApi } from "../../data/people.ts";
import { removeRowLabel, useLanguage, useT } from "../../i18n/index.tsx";
import { useFocusOnChange } from "../../ui/focus.ts";
import {
	BilingualField,
	BilingualText,
	Button,
	Card,
	Checkbox,
	DateField,
	Dialog,
	EmptyState,
	IconButton,
	LoadMore,
	SearchInput,
	SectionHeader,
	TextArea,
	TextField,
	useConfirm,
} from "../../ui/index.ts";
import { MoreFields } from "../../ui/MoreFields.tsx";
import { ContactLabel, ContactType, ServiceSuggestion, TaxIdField } from "../ContactFields.tsx";
import { MoveButton } from "./ContactMove.tsx";
import { newContact, newTitle, replaceAt } from "./model.ts";
import { Choice, Loading, useOnline, usePeopleSettings } from "./shared.tsx";

export function Pair({
	label,
	value,
	change,
	multiline = false,
	required = false,
}: {
	label: string;
	value: Bilingual;
	change: (value: Bilingual) => void;
	multiline?: boolean;
	required?: boolean;
}) {
	const t = useT();
	return (
		<BilingualField
			label={label}
			value={value}
			multiline={multiline}
			maxLength={
				(multiline ? contactEditSchema.shape.value : personEditSchema.shape.name.shape.local)
					.maxLength ?? undefined
			}
			localPlaceholder=""
			latinPlaceholder=""
			onChange={change}
			error={required && isEmptyBilingual(value) && t("common.required")}
		/>
	);
}
function Remove({ what, onRemove }: { what: string; onRemove: () => void }) {
	const confirm = useConfirm();
	const { language } = useLanguage();
	const t = useT();
	const title = removeRowLabel(language, what);
	return (
		<IconButton
			icon={Trash2}
			variant="ghost"
			label={title}
			onClick={async () => {
				if (
					await confirm({
						title,
						description: t("people.keepImages"),
						tone: "danger",
						confirmLabel: t("common.remove"),
					})
				)
					onRemove();
			}}
		/>
	);
}

export function FollowFields({
	edit,
	change,
}: {
	edit: PersonEdit;
	change: (patch: Partial<PersonEdit>) => void;
}) {
	const t = useT();
	return (
		<>
			<DateField
				label={t("people.nextFollowupDate")}
				value={edit.nextFollowupDate ?? ""}
				onValueChange={(value) => change({ nextFollowupDate: value || null })}
			/>
			<TextArea
				label={t("people.nextFollowupNote")}
				maxLength={2000}
				value={edit.nextFollowupNote}
				onValueChange={(nextFollowupNote) => change({ nextFollowupNote })}
			/>
		</>
	);
}

/** The Add button and its rows are siblings. Ignore any rows nested inside a role. */
export function useRowRemovalFocus(count: number) {
	const add = useRef<HTMLButtonElement>(null);
	const removed = useRef<number | null>(null);
	useFocusOnChange(count, () => {
		const index = removed.current;
		removed.current = null;
		if (index === null) return;
		const rows = add.current?.parentElement?.querySelectorAll(":scope > [data-editor-row]");
		const row = rows?.[index] ?? rows?.[index - 1];
		return row?.querySelector<HTMLElement>("select, input") ?? add.current;
	});
	return { add, removed };
}

export function Contacts({
	role = false,
	label,
	rows,
	change,
}: {
	label: string;
	role?: boolean;
	rows: ContactEdit[];
	change: (value: ContactEdit[]) => void;
}) {
	const t = useT();
	const { add, removed } = useRowRemovalFocus(rows.length);
	const region = usePeopleSettings().data?.preferences.defaultRegion;
	const tax = role ? rows.findIndex(isTaxId) : -1;
	return (
		<section className="space-y-3">
			<SectionHeader title={label} />
			{rows.map((row, i) => {
				const patch = (fields: Partial<ContactEdit>) =>
					change(replaceAt(rows, i, { ...row, ...fields }));
				return (
					<div
						key={row.id ?? `contact-${i}`}
						data-editor-row
						className="grid gap-3 rounded-xl bg-surface-subtle p-3"
					>
						<div className="flex items-end gap-2">
							<div className="min-w-0 flex-1">
								{i === tax ? (
									<TaxIdField value={row.value} change={(value) => patch({ value })} />
								) : (
									<ContactType
										contact={row}
										area="people"
										offerTaxId={role && tax < 0}
										change={patch}
									/>
								)}
							</div>
							<Remove
								what={i === tax ? t("cards.taxId") : t(`people.contact.${row.kind}`)}
								onRemove={() => {
									removed.current = i;
									change(replaceAt(rows, i, null));
								}}
							/>
						</div>
						{i !== tax &&
							(row.kind === "address" ? (
								<Pair
									label={t("people.contact.address")}
									multiline
									value={{ local: row.value, latin: row.valueLatin }}
									change={(v) => patch({ value: v.local, valueLatin: v.latin })}
									required
								/>
							) : (
								<>
									<TextField
										label={t("people.value")}
										maxLength={2000}
										value={row.value}
										onValueChange={(value) => patch({ value })}
										error={!row.value.trim() && !row.valueLatin.trim() && t("common.required")}
									/>
									{row.valueLatin && (
										<TextField
											label={t("people.latinValue")}
											value={row.valueLatin}
											maxLength={2000}
											onValueChange={(valueLatin) => patch({ valueLatin })}
										/>
									)}
								</>
							))}
						<ServiceSuggestion contact={row} region={region} change={(label) => patch({ label })} />
						{i !== tax && (
							<MoreFields filled={!!(row.label || row.extension)}>
								<div className="grid gap-3 sm:grid-cols-2">
									<ContactLabel
										title={t("people.label")}
										contact={row}
										change={(label) => patch({ label })}
									/>
									{(PHONE_KINDS.includes(row.kind) || row.extension) && (
										<TextField
											label={t("people.extension")}
											maxLength={20}
											value={row.extension}
											onValueChange={(extension) => patch({ extension })}
										/>
									)}
								</div>
							</MoreFields>
						)}
						<div className="flex flex-wrap gap-x-6">
							<Checkbox
								label={t("people.primary")}
								checked={row.isPrimary}
								onCheckedChange={(isPrimary) => patch({ isPrimary })}
							/>
							<Checkbox
								label={t("people.retired")}
								checked={row.status === "retired"}
								onCheckedChange={(retired) => patch({ status: retired ? "retired" : "active" })}
							/>
							<MoveButton row={row} />
						</div>
					</div>
				);
			})}
			<Button
				ref={add}
				size="sm"
				variant="secondary"
				leadingIcon={Plus}
				disabled={rows.length >= 100}
				onClick={() => change([...rows, newContact()])}
			>
				{t("people.newContact")}
			</Button>
			{role && tax < 0 && (
				<Button
					size="sm"
					variant="secondary"
					leadingIcon={Plus}
					disabled={rows.length >= 100}
					onClick={() => change([...rows, { ...newContact(), ...taxIdContact("") }])}
				>
					{t("cards.addTaxId")}
				</Button>
			)}
		</section>
	);
}

type PatchRole = (patch: Partial<IdentityEdit>) => void;
export function OrganizationPicker({
	patch,
	close,
}: {
	patch: (choice: {
		organizationId: string;
		organization: Bilingual;
		organizationKind: IdentityEdit["organizationKind"];
	}) => void;
	close: () => void;
}) {
	const t = useT();
	const [q, set] = useState("");
	const online = useOnline();
	const result = useInfiniteQuery({
		queryKey: [...queryKeys.organizations, "picker", q],
		initialPageParam: undefined as string | undefined,
		queryFn: ({ pageParam }) => peopleApi.organizations(q, pageParam),
		getNextPageParam: (page) => page.nextCursor,
	});
	return (
		<Dialog open title={t("people.pickOrg")} onClose={close}>
			<SearchInput
				label={t("people.pickOrg")}
				placeholder={t("people.organization")}
				onSearch={set}
				maxLength={200}
			/>
			{!result.data || result.error ? (
				<Loading query={result} />
			) : (
				<>
					{result.data.pages[0]?.total === 0 && (
						<EmptyState
							titleAs="h3"
							title={t("common.emptyTitle")}
							action={<Button onClick={close}>{t("nav.back")}</Button>}
						/>
					)}
					{result.data.pages
						.flatMap((p) => p.items)
						.map((org) => (
							<button
								type="button"
								className="block min-h-11 w-full border-b border-hairline py-3 text-left [overflow-wrap:anywhere] hover:bg-surface-tint"
								key={org.id}
								onClick={() => {
									patch({
										organizationId: org.id,
										organization: org.name,
										organizationKind: org.kind,
									});
									close();
								}}
							>
								<BilingualText value={org.name} inline /> · {t(`people.org.${org.kind}`)}
							</button>
						))}
					<LoadMore
						hasMore={online && result.hasNextPage}
						loading={result.isFetchingNextPage}
						onLoadMore={() => void result.fetchNextPage()}
					/>
				</>
			)}
		</Dialog>
	);
}

type RoleSectionProps = { role: IdentityEdit; patch: PatchRole };

function OrganizationFields({ role, patch }: RoleSectionProps) {
	const t = useT();
	const online = useOnline();
	const [picker, show] = useState(false);
	return (
		<>
			<div className="space-y-2">
				<Button size="sm" variant="secondary" disabled={!online} onClick={() => show(true)}>
					{t("people.pickOrg")}
				</Button>
				{picker && <OrganizationPicker close={() => show(false)} patch={patch} />}
				<Pair
					label={t("people.organization")}
					value={role.organization}
					change={(organization) => patch({ organization, organizationId: null })}
				/>
				{!role.organizationId && (
					<p className="text-sm text-ink-secondary">{t("people.orgHint")}</p>
				)}
			</div>
			{role.organizationId ? (
				<p>
					{t("people.orgKind")} · {t(`people.org.${role.organizationKind}`)}
				</p>
			) : (
				<Choice
					label={t("people.orgKind")}
					value={role.organizationKind}
					values={ORG_KINDS}
					display={(kind) => t(`people.org.${kind}`)}
					change={(organizationKind) => patch({ organizationKind })}
				/>
			)}
			<Pair
				label={t("people.department")}
				value={role.department}
				change={(department) => patch({ department })}
			/>
		</>
	);
}

function RoleTitles({ role, patch }: RoleSectionProps) {
	const t = useT();
	const { add, removed } = useRowRemovalFocus(role.titles.length);
	return (
		<div className="space-y-3">
			{role.titles.map((row, i) => {
				const change = (fields: Partial<typeof row>) =>
					patch({ titles: replaceAt(role.titles, i, { ...row, ...fields }) });
				return (
					<div
						key={row.id ?? `title-${i}`}
						data-editor-row
						className="space-y-1 rounded-xl bg-surface-subtle p-3"
					>
						<Pair
							label={t("people.title")}
							value={row.title}
							change={(title) => change({ title })}
							required
						/>
						<div className="flex items-center justify-between">
							<Checkbox
								label={t("people.current")}
								checked={row.isCurrent}
								onCheckedChange={(isCurrent) => change({ isCurrent })}
							/>
							<Remove
								what={t("people.title")}
								onRemove={() => {
									removed.current = i;
									patch({ titles: replaceAt(role.titles, i, null) });
								}}
							/>
						</div>
						{row.id && row.isCurrent && (
							<p className="text-sm text-ink-secondary">{t("people.history")}</p>
						)}
					</div>
				);
			})}
			<Button
				ref={add}
				size="sm"
				variant="secondary"
				leadingIcon={Plus}
				disabled={role.titles.length >= 50}
				onClick={() => patch({ titles: [...role.titles, newTitle()] })}
			>
				{t("people.newTitle")}
			</Button>
		</div>
	);
}

function RoleDatesAndNote({ role, patch }: RoleSectionProps) {
	const t = useT();
	return (
		<MoreFields filled={!!(role.startDate || role.endDate || role.note)}>
			<div className="grid gap-3 sm:grid-cols-2">
				<DateField
					label={t("people.start")}
					value={role.startDate ?? ""}
					onValueChange={(date) => patch({ startDate: date || null })}
				/>
				<DateField
					label={t("people.end")}
					value={role.endDate ?? ""}
					onValueChange={(date) => patch({ endDate: date || null })}
				/>
			</div>
			<TextArea
				rows={2}
				label={t("people.roleNote")}
				value={role.note}
				maxLength={4000}
				onValueChange={(note) => patch({ note })}
			/>
		</MoreFields>
	);
}

export const RoleFields = memo(function RoleFields({
	role,
	index,
	update,
}: {
	role: IdentityEdit;
	index: number;
	update: (index: number, value: IdentityEdit | null) => void;
}) {
	const t = useT();
	const label = t("people.role", { n: index + 1 });
	const patch: PatchRole = (fields) => update(index, { ...role, ...fields });
	return (
		<Card as="section" data-editor-row aria-label={label} className="grid gap-4">
			<div>
				<SectionHeader
					className="pb-0!"
					title={label}
					action={<Remove what={label} onRemove={() => update(index, null)} />}
				/>
				<div className="flex flex-wrap gap-x-6">
					<Checkbox
						label={t("people.primary")}
						checked={role.isPrimary}
						onCheckedChange={(isPrimary) => patch({ isPrimary })}
					/>
					<Checkbox
						label={t("people.current")}
						checked={role.isCurrent}
						onCheckedChange={(isCurrent) => patch({ isCurrent })}
					/>
				</div>
			</div>
			<OrganizationFields role={role} patch={patch} />
			<RoleTitles role={role} patch={patch} />
			<RoleDatesAndNote role={role} patch={patch} />
			<Contacts
				role
				label={t("people.roleContacts")}
				rows={role.contacts}
				change={(contacts) => patch({ contacts })}
			/>
		</Card>
	);
});

import { Plus, Trash2 } from "lucide-react";
import { DRAFT_LIMITS } from "../../../shared/api.ts";
import {
	type Bilingual,
	bilingual,
	displayText,
	hasMatchableText,
} from "../../../shared/bilingual.ts";
import {
	type CardDraft,
	type DraftIdentity,
	type ExtractedContact,
	parseCheckReason,
	readFieldPath,
} from "../../../shared/extraction.ts";
import { isTaxId, printedTaxId, taxIdContact } from "../../../shared/tax-id.ts";
import { ORG_KINDS, PHONE_KINDS, TAG_CATEGORIES } from "../../../shared/vocab.ts";
import { removeRowLabel, useLanguage, useT } from "../../i18n/index.tsx";
import {
	Badge,
	BilingualField,
	Button,
	Card,
	Checkbox,
	IconButton,
	SectionHeader,
	Select,
	TextArea,
	TextField,
	useConfirm,
} from "../../ui/index.ts";
import { MoreFields } from "../../ui/MoreFields.tsx";
import { ContactLabel, ContactType, ServiceSuggestion, TaxIdField } from "../ContactFields.tsx";
import { useNumberDisplay } from "../phone.ts";
import { markTaxId, moveTaxId, newRole, shiftMarks, taxIdSlot } from "./model.ts";
import { usePreferences } from "./shared.tsx";

type Modify = (draft: CardDraft) => void;
function useDraftEdits(draft: CardDraft, onChange: (value: CardDraft) => void) {
	const t = useT();
	const confirm = useConfirm();
	const { language } = useLanguage();
	const preferences = usePreferences();
	const display = useNumberDisplay(preferences);
	function edit(modify: Modify) {
		const next = structuredClone(draft);
		modify(next);
		onChange(next);
	}
	function remove(list: string, index: number, label: string, modify: Modify) {
		const title = removeRowLabel(language, label);
		return (
			<IconButton
				icon={Trash2}
				variant="ghost"
				label={title}
				onClick={async () => {
					if (
						await confirm({
							title,
							description: t("cards.removeHint"),
							tone: "danger",
						})
					)
						edit((d) => {
							modify(d);
							d.uncertain = shiftMarks(d.uncertain, list, index);
						});
				}}
			/>
		);
	}
	return { draft, edit, remove, t, display, region: preferences?.defaultRegion };
}

type DraftEdits = ReturnType<typeof useDraftEdits>;

function UncertainMark({
	draft,
	edit,
	path,
	reason,
}: Pick<DraftEdits, "draft" | "edit"> & { path: string; reason: string }) {
	const t = useT();
	const parsed = parseCheckReason(reason);
	return (
		<div className="my-1 flex flex-wrap items-center gap-2 rounded-xl bg-warning-50 px-3 py-1 text-sm text-warning-700">
			<Badge tone="warning">{t("cards.status.draft")}</Badge>
			<strong>{readFieldPath(draft, path.replace(/^suggestedTags\[/, "tags[")) || path}</strong>
			<span>{parsed ? t(`cards.reasons.${parsed.code}`, { detail: parsed.detail }) : reason}</span>
			<Button
				className="ml-auto"
				size="sm"
				variant="ghost"
				onClick={() =>
					edit((d) => {
						d.uncertain = d.uncertain.filter((m) => m.path !== path);
					})
				}
			>
				{t("cards.checked")}
			</Button>
		</div>
	);
}

/** Build inline marks while rendering the fields so unmatched paths can be shown at the end. */
function draftFields({ draft, edit, t, remove, display, region }: DraftEdits) {
	const marked = new Set<string>();
	function marks(path: string) {
		marked.add(path);
		return draft.uncertain
			.filter((item) => item.path === path)
			.map(({ reason }) => (
				<UncertainMark
					key={`${path}-${reason}`}
					draft={draft}
					edit={edit}
					path={path}
					reason={reason}
				/>
			));
	}
	function pair(
		path: string,
		label: string,
		value: Bilingual,
		update: (draft: CardDraft, value: Bilingual) => void,
	) {
		return (
			<div>
				<BilingualField
					label={label}
					value={value}
					onChange={(next) => edit((d) => update(d, next))}
					localPlaceholder=""
					latinPlaceholder=""
					error={
						(value.latin.length > 500 || value.local.length > 500) &&
						t("cards.limit", { count: 500 })
					}
					collapseLatin={!draft.uncertain.some((mark) => mark.path === `${path}.latin`)}
					className="[&_input]:min-w-0"
				/>
				{marks(`${path}.local`)}
				{marks(`${path}.latin`)}
			</div>
		);
	}
	function phoneHint(contact: ExtractedContact, value: string) {
		const local = display(contact.kind, value);
		return (
			local !== value && <span title={value}>{t("cards.localNumber", { number: local })}</span>
		);
	}
	return { draft, edit, t, remove, marks, pair, marked, phoneHint, region };
}

type DraftFields = ReturnType<typeof draftFields>;
type ContactRows = (draft: CardDraft) => ExtractedContact[];

function renderContact(
	fields: DraftFields,
	path: string,
	rows: ContactRows,
	contact: ExtractedContact,
	i: number,
	tax: number,
) {
	const { edit, t, remove, marks } = fields;
	const base = `${path}[${i}]`;
	const patch = (part: Partial<ExtractedContact>) =>
		edit((d) => Object.assign(rows(d)[i] as ExtractedContact, part));
	if (i === tax)
		return (
			<div key={base} className="grid min-w-0 gap-2 border-t border-hairline pt-3">
				<div className="flex items-start gap-1">
					<div className="min-w-0 flex-1">
						<TaxIdField
							value={contact.value}
							change={(value) =>
								edit((d) => {
									const row = rows(d)[i];
									if (row) row.value = value;
									markTaxId(d, `${base}.value`, value);
								})
							}
						/>
					</div>
					{remove(path, i, t("cards.taxId"), (d) => rows(d).splice(i, 1))}
				</div>
				{marks(`${base}.value`)}
			</div>
		);
	return (
		<div key={base} className="grid min-w-0 gap-2 border-t border-hairline pt-3">
			<div className="flex items-start gap-1">
				<ContactType
					contact={contact}
					area="cards"
					offerTaxId={path !== "sharedContacts" && tax < 0}
					change={patch}
				/>
				{remove(path, i, t(`people.contact.${contact.kind}`), (d) => rows(d).splice(i, 1))}
			</div>
			{marks(`${base}.kind`)}
			{contact.kind === "address" ? (
				<TextArea
					label={t("cards.value")}
					maxLength={2000}
					value={contact.value}
					onValueChange={(value) => patch({ value })}
				/>
			) : (
				<TextField
					hint={fields.phoneHint(contact, contact.value)}
					label={t("cards.value")}
					maxLength={2000}
					value={contact.value}
					onValueChange={(value) => patch({ value })}
				/>
			)}
			{marks(`${base}.value`)}
			<ServiceSuggestion
				region={fields.region}
				contact={contact}
				change={(label) => patch({ label })}
			/>
			{renderContactExtras(fields, contact, base, patch)}
		</div>
	);
}

function renderContactExtras(
	{ draft, t, marks, phoneHint }: DraftFields,
	contact: ExtractedContact,
	base: string,
	patch: (part: Partial<ExtractedContact>) => void,
) {
	return (
		<MoreFields
			filled={
				!!(
					contact.label ||
					contact.valueLatin ||
					(PHONE_KINDS.includes(contact.kind) && contact.extension) ||
					draft.uncertain.some((mark) =>
						["label", "valueLatin", "extension"].some((key) => mark.path === `${base}.${key}`),
					)
				)
			}
		>
			{(contact.kind === "address" ||
				contact.valueLatin ||
				draft.uncertain.some((mark) => mark.path === `${base}.valueLatin`)) && (
				<TextArea
					label={t("cards.addressLatin")}
					hint={phoneHint(contact, contact.valueLatin)}
					maxLength={2000}
					value={contact.valueLatin}
					onValueChange={(valueLatin) => patch({ valueLatin })}
				/>
			)}
			{marks(`${base}.valueLatin`)}
			<ContactLabel
				title={t("cards.label")}
				contact={contact}
				change={(label) => patch({ label })}
			/>
			{marks(`${base}.label`)}
			{PHONE_KINDS.includes(contact.kind) && (
				<TextField
					label={t("cards.ext")}
					maxLength={20}
					value={contact.extension}
					onValueChange={(extension) => patch({ extension })}
				/>
			)}
			{marks(`${base}.extension`)}
		</MoreFields>
	);
}

function renderContacts(fields: DraftFields, path: string, rows: ContactRows) {
	const { draft, edit, t } = fields;
	const list = rows(draft);
	const role = path !== "sharedContacts";
	const tax = role ? list.findIndex(isTaxId) : -1;
	return (
		<>
			{list.map((contact, i) => renderContact(fields, path, rows, contact, i, tax))}
			<Button
				variant="secondary"
				leadingIcon={Plus}
				disabled={list.length >= 100}
				onClick={() =>
					edit((d) =>
						rows(d).push({ kind: "mobile", value: "", valueLatin: "", label: "", extension: "" }),
					)
				}
			>
				{t("cards.addContact")}
			</Button>
			{role && tax < 0 && (
				<Button
					variant="secondary"
					leadingIcon={Plus}
					disabled={list.length >= 100}
					onClick={() => edit((d) => rows(d).push(taxIdContact("")))}
				>
					{t("cards.addTaxId")}
				</Button>
			)}
		</>
	);
}

function renderPerson({ draft, t, edit, marks, pair }: DraftFields) {
	return (
		<Card className="grid gap-3">
			{pair("person.name", t("cards.name"), draft.person.name, (d, v) => {
				d.person.name = v;
			})}
			{(["reading", "nickname"] as const).map((key) => (
				<div key={key}>
					<TextField
						label={t(`cards.${key}`)}
						maxLength={200}
						value={draft.person[key]}
						onValueChange={(value) =>
							edit((d) => {
								d.person[key] = value;
							})
						}
					/>
					{marks(`person.${key}`)}
				</div>
			))}
		</Card>
	);
}

function renderTitles(
	{ t, edit, pair, remove }: DraftFields,
	role: DraftIdentity,
	path: string,
	row: (d: CardDraft) => DraftIdentity,
) {
	return (
		<>
			{role.titles.map((title, j) => {
				const base = `${path}.titles[${j}]`;
				return (
					<div className="relative" key={base}>
						<div className="min-w-0 flex-1">
							{pair(base, t("cards.title"), title, (d, v) => {
								row(d).titles[j] = v;
							})}
						</div>
						<div className="absolute -right-2 -top-2">
							{remove(`${path}.titles`, j, t("cards.title"), (d) => row(d).titles.splice(j, 1))}
						</div>
					</div>
				);
			})}
			<Button
				leadingIcon={Plus}
				variant="secondary"
				disabled={role.titles.length >= 50}
				onClick={() => edit((d) => row(d).titles.push(bilingual()))}
			>
				{t("cards.addTitle")}
			</Button>
		</>
	);
}

function renderRole(fields: DraftFields, role: DraftIdentity, i: number) {
	const { t, edit, marks, pair, remove } = fields;
	const path = `identities[${i}]`;
	const row = (d: CardDraft) => d.identities[i] as DraftIdentity;
	const label = t("cards.role", { n: i + 1 });
	return (
		<Card key={path} className="grid gap-3 min-w-0">
			<SectionHeader
				title={label}
				action={remove("identities", i, label, (d) => {
					d.identities.splice(i, 1);
					if (role.isPrimary && d.identities[0]) d.identities[0].isPrimary = true;
				})}
			/>
			<Checkbox
				label={t("cards.primary")}
				checked={role.isPrimary}
				onCheckedChange={(checked) =>
					edit((d) => {
						for (const [n, r] of d.identities.entries()) r.isPrimary = checked && i === n;
					})
				}
			/>
			{pair(`${path}.organization`, t("cards.org"), role.organization, (d, v) => {
				row(d).organization = v;
				row(d).organizationId = null;
			})}
			<Select
				label={t("cards.orgKind")}
				options={ORG_KINDS.map((value) => ({ value, label: t(`cards.orgs.${value}`) }))}
				value={role.organizationKind}
				onValueChange={(kind) =>
					edit((d) => {
						row(d).organizationKind = kind as DraftIdentity["organizationKind"];
					})
				}
			/>
			{marks(`${path}.organizationKind`)}
			{pair(`${path}.department`, t("cards.department"), role.department, (d, v) => {
				row(d).department = v;
			})}
			{renderTitles(fields, role, path, row)}
			{renderContacts(fields, `${path}.contacts`, (d) => row(d).contacts)}
		</Card>
	);
}

function renderOtherText(
	{ draft, t, edit, remove, marks }: DraftFields,
	addToNote: (line: string) => void,
) {
	return (
		<>
			<SectionHeader title={t("cards.other")} />
			{draft.otherText.map((value, i) => {
				const path = `otherText[${i}]`;
				const digits = printedTaxId(value);
				return (
					<div key={path}>
						<div className="flex items-start gap-2">
							<TextArea
								containerClassName="flex-1 min-w-0"
								label={t("cards.other")}
								maxLength={DRAFT_LIMITS.otherText}
								value={value}
								onValueChange={(next) =>
									edit((d) => {
										d.otherText[i] = next;
									})
								}
							/>
							{remove("otherText", i, t("cards.other"), (d) => d.otherText.splice(i, 1))}
						</div>
						{marks(path)}
						<div className="flex flex-wrap gap-1">
							<Button
								size="sm"
								variant="secondary"
								disabled={!value.trim()}
								onClick={() => addToNote(value)}
							>
								{t("cards.addToNote")}
							</Button>
							{digits &&
								draft.identities.map((role, n) => {
									const name = [t("cards.role", { n: n + 1 }), displayText(role.organization)]
										.filter(Boolean)
										.join(" · ");
									return (
										<Button
											key={name}
											size="sm"
											variant="secondary"
											className="max-w-full [overflow-wrap:anywhere]"
											disabled={taxIdSlot(role) === undefined}
											onClick={() => edit((d) => moveTaxId(d, i, n))}
										>
											{t("cards.useTax", { role: name })}
										</Button>
									);
								})}
						</div>
					</div>
				);
			})}
			<Button
				variant="secondary"
				leadingIcon={Plus}
				disabled={draft.otherText.length >= DRAFT_LIMITS.otherTexts}
				onClick={() => edit((d) => d.otherText.push(""))}
			>
				{t("cards.addOther")}
			</Button>
		</>
	);
}

function DraftTags({ draft, edit, remove }: DraftEdits) {
	const t = useT();
	return (
		<>
			<SectionHeader title={t("nav.tags")} />
			{draft.tags.map((tag, i) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: Controlled fields follow the draft path and tags have no ids.
				<div className="grid gap-2" key={`tags[${i}]`}>
					<div className="flex items-start gap-2">
						<TextField
							containerClassName="flex-1 min-w-0"
							label={t("cards.tag")}
							maxLength={60}
							value={tag.name}
							error={
								!tag.name.trim()
									? t("common.required")
									: !hasMatchableText(tag.name)
										? t("people.tagText")
										: tag.name.length > 60 && t("cards.limit", { count: 60 })
							}
							onValueChange={(name) =>
								edit((d) => {
									d.tags[i] = { ...tag, name };
								})
							}
						/>
						{remove("tags", i, t("cards.tag"), (d) => d.tags.splice(i, 1))}
					</div>
					<Select
						label={t("cards.category")}
						value={tag.category}
						options={TAG_CATEGORIES.map((value) => ({
							value,
							label: t(`tagCategories.${value}`),
						}))}
						onValueChange={(category) =>
							edit((d) => {
								d.tags[i] = { ...tag, category: category as typeof tag.category };
							})
						}
					/>
				</div>
			))}
			<Button
				variant="secondary"
				leadingIcon={Plus}
				disabled={draft.tags.length >= 200}
				onClick={() => edit((d) => d.tags.push({ name: "", category: "custom" }))}
			>
				{t("cards.addTag")}
			</Button>
		</>
	);
}

export function DraftEditor({
	draft,
	addToNote,
	onChange,
}: {
	draft: CardDraft;
	addToNote: (line: string) => void;
	onChange: (value: CardDraft) => void;
}) {
	const edits = useDraftEdits(draft, onChange);
	const { t, edit } = edits;
	const fields = draftFields(edits);
	const { marks, marked } = fields;

	return (
		<div className="grid gap-3">
			{renderPerson(fields)}
			{draft.identities.map((role, i) => renderRole(fields, role, i))}
			<Button
				variant="secondary"
				fullWidth
				leadingIcon={Plus}
				disabled={draft.identities.length >= 100}
				onClick={() => edit((d) => d.identities.push(newRole(!d.identities.length)))}
			>
				{t("cards.addRole")}
			</Button>
			<Card className="grid gap-3">
				<SectionHeader title={t("cards.shared")} />
				{renderContacts(fields, "sharedContacts", (d) => d.sharedContacts)}
			</Card>
			<Card className="grid gap-3">
				{renderOtherText(fields, addToNote)}
				<DraftTags {...edits} />
			</Card>
			{[...new Set(draft.uncertain.map((mark) => mark.path))]
				.filter((path) => !marked.has(path))
				.map(marks)}
		</div>
	);
}

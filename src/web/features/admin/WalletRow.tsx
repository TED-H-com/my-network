import { useRef } from "react";
import { Link } from "wouter";
import { joinBilingual } from "../../../shared/bilingual.ts";
import { CHECK_REASONS } from "../../../shared/extraction.ts";
import type { WalletPreview, WalletRow } from "../../../shared/wallet.ts";
import { useT } from "../../i18n/index.tsx";
import { Card, Select } from "../../ui/index.ts";
import { fieldLabel } from "../overview/logic.ts";
import { WalletPicture } from "./WalletPicture.tsx";

function Draft({ row, longNotes }: { row: WalletRow; longNotes: WalletPreview["longNotes"] }) {
	const t = useT();
	const { draft } = row;
	const contacts = [...draft.sharedContacts, ...draft.identities.flatMap((role) => role.contacts)];
	return (
		<>
			{draft.identities.map((role, i) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: Printed roles are immutable and ordered.
				<p key={i}>
					{[role.organization, role.department, ...role.titles]
						.map((pair) => joinBilingual(pair))
						.filter(Boolean)
						.join(" · ")}
				</p>
			))}
			{contacts.map((item, i) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: Identical printed details can repeat.
				<p key={i}>
					{[
						t(`cards.contacts.${item.kind}`),
						item.label,
						item.value,
						item.valueLatin,
						item.extension && `${t("overview.fields.extension")} ${item.extension}`,
					]
						.filter(Boolean)
						.join(" · ")}
				</p>
			))}
			{draft.tags.length > 0 && (
				<p>
					{t("people.tags")} · {draft.tags.map((tag) => tag.name).join(" · ")}
				</p>
			)}
			<p>
				{t("wallet.created")} · {row.creationDate ?? "—"}
			</p>
			{row.receivedDate && (
				<p>
					{t("wallet.received")} · {row.receivedDate}
				</p>
			)}
			{row.note && (
				<details>
					<summary className="cursor-pointer py-2">{t("admin.note")}</summary>
					<p className="whitespace-pre-wrap">{row.note}</p>
				</details>
			)}
			{draft.uncertain.some((u) => u.reason === CHECK_REASONS.walletNameOrder) && (
				<p>{t("wallet.order")}</p>
			)}
			{row.warnings.map(({ reason }) => {
				// Every long note carries this warning. Its text asks for a choice, so it fits only
				// while none was made. A row skipped by that choice says so beside its details.
				const text =
					reason !== "wallet_long_note" || longNotes === null
						? t(`errors.wallet.${reason}`)
						: longNotes === "omitBackground" && t("wallet.omitted");
				return (
					text && (
						<p key={reason} className="text-warning-700">
							{text}
						</p>
					)
				);
			})}
		</>
	);
}

function Closed({ row }: { row: WalletRow }) {
	const t = useT();
	if (row.status === "alreadyHere")
		return (
			<p>
				<Link className="text-brand-700 underline" href={`/cards/${row.cardId}`}>
					{t("wallet.alreadyHere")}
				</Link>{" "}
				{row.contentMatch === "different" && t("wallet.different")}
			</p>
		);
	if (row.status === "deleted") return <p>{t("wallet.removed")}</p>;
	return (
		<>
			{row.skip && <p>{t("wallet.skipped")}</p>}
			{row.reason && row.reason !== "wallet_tag_name" && <p>{t(`errors.wallet.${row.reason}`)}</p>}
			{row.problems.map((problem) => {
				const { field } = problem;
				if (problem.reason === "wallet_tag_name")
					return (
						<p key={`tag:${field}`}>
							{problem.name} · {t("errors.wallet.wallet_tag_name")}
						</p>
					);
				return (
					<p key={field}>
						{t("wallet.limit", {
							field:
								field === "note"
									? t("admin.note")
									: field.startsWith("tags")
										? t("people.tags")
										: fieldLabel(field, t, row.draft),
							actual: problem.actual,
							limit: problem.limit,
						})}
					</p>
				);
			})}
		</>
	);
}

function Choice({
	row,
	suggested,
	incoming,
	value,
	unsaved,
	choose,
}: {
	row: WalletRow;
	suggested: NonNullable<WalletRow["suggested"]>;
	incoming: string;
	value: string;
	unsaved: boolean;
	choose: (value: string) => void;
}) {
	const t = useT();
	return (
		<Select
			label={t("admin.action", { incoming })}
			value={value}
			onValueChange={choose}
			hint={
				!row.contactOnly && row.candidates.length > 0
					? t("errors.wallet.wallet_card_merge")
					: undefined
			}
			options={[
				{ value: "", label: unsaved ? t("admin.skip") : t(`wallet.suggest.${suggested}`) },
				...(!row.contactOnly ? [{ value: "draft", label: t("wallet.draft") }] : []),
				...(row.hasSubstance ? [{ value: "new", label: t("wallet.create") }] : []),
				...(row.contactOnly
					? row.candidates.map((c) => ({
							value: c.personId,
							label: t("wallet.merge", { name: c.displayName }),
						}))
					: []),
				...(!unsaved ? [{ value: "skip", label: t("admin.skip") }] : []),
			]}
		/>
	);
}

export function RecordRow({
	row,
	preview,
	value,
	unsaved,
	choose,
	missing,
}: {
	row: WalletRow;
	preview: WalletPreview;
	value: string;
	unsaved: boolean;
	choose: (value: string) => void;
	missing: () => void;
}) {
	const t = useT();
	const title = useRef<HTMLHeadingElement>(null);
	// The server suggests an action only for a row that can still be imported. Possible matches
	// and the choice belong to those rows.
	const { position, candidates, duplicatePosition, suggested } = row;
	const incoming = t("admin.position", {
		position,
		name: joinBilingual(row.draft.person.name) || t("admin.unnamed"),
	});
	return (
		<Card as="article" padding="sm" className="grid grid-cols-1 gap-4 sm:grid-cols-2">
			<div className="grid min-w-0 content-start gap-1.5">
				<h4
					ref={title}
					tabIndex={-1}
					className="scroll-mt-20 text-base font-semibold text-ink-primary"
				>
					{incoming}
				</h4>
				{row.pictures.front && (
					<WalletPicture
						token={preview.token}
						digest={preview.digest}
						position={position}
						incoming={incoming}
						missing={missing}
						onRetry={() => title.current?.focus()}
					/>
				)}
				<Draft row={row} longNotes={preview.longNotes} />
			</div>
			<div className="grid min-w-0 content-start gap-3">
				{suggested ? (
					<>
						{duplicatePosition !== null && (
							<p className="font-medium text-warning-700">
								{t("admin.peer", { position: duplicatePosition })}
							</p>
						)}
						{candidates.length > 0 && (
							<h5 className="font-semibold text-warning-700">{t("admin.duplicates")}</h5>
						)}
						{candidates.map(({ personId, displayName, headline, reasons }, index) => (
							<div className="rounded-lg bg-surface-subtle p-3" key={personId}>
								<strong>{t("admin.match", { index: index + 1, name: displayName })}</strong>
								{headline && (
									<p>
										{joinBilingual(headline.organization)} {joinBilingual(headline.title)}
									</p>
								)}
								<p>{reasons.map((reason) => t(`cards.match.${reason}`)).join(" · ")}</p>
							</div>
						))}
						<Choice
							row={row}
							unsaved={unsaved}
							suggested={suggested}
							incoming={incoming}
							value={value}
							choose={choose}
						/>
					</>
				) : (
					<Closed row={row} />
				)}
			</div>
		</Card>
	);
}

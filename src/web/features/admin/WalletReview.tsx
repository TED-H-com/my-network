import { useRef } from "react";
import type { WalletDecision, WalletPreview, WalletRow } from "../../../shared/wallet.ts";
import { useT } from "../../i18n/index.tsx";
import { useFocusOnChange } from "../../ui/focus.ts";
import { Button, LoadMore, Switch, TextField } from "../../ui/index.ts";
import { Facts, Save } from "./common.tsx";
import { Radios } from "./WalletOptions.tsx";
import { RecordRow } from "./WalletRow.tsx";

function Summary({ preview }: { preview: WalletPreview }) {
	const t = useT();
	const { summary, notImported, ignoredCount, ignored } = preview;
	return (
		<>
			<Facts
				rows={(
					[
						"total",
						"new",
						"alreadyHere",
						"deleted",
						"contactOnly",
						"croppedOnly",
						"blocked",
						"longNotes",
					] as const
				).map((key) => [t(`wallet.${key}`), summary[key]])}
			/>
			{summary.enhanced > 0 && <p>{t("wallet.enhanced", { count: summary.enhanced })}</p>}
			{summary.emailDrafts > 0 && <p>{t("wallet.emailDrafts", { count: summary.emailDrafts })}</p>}
			{notImported.length > 0 && (
				<div>
					<h4>{t("wallet.unknown")}</h4>
					<Facts rows={notImported.map(({ name, count }) => [name, count])} />
				</div>
			)}
			{ignoredCount > 0 && (
				<details>
					<summary className="cursor-pointer py-2">
						{t("wallet.ignored", { count: ignoredCount })}
					</summary>
					<ul>
						{ignored.map((name) => (
							<li key={name}>{name}</li>
						))}
					</ul>
				</details>
			)}
		</>
	);
}

export function WalletReview({
	preview,
	read,
	onlyUndecided,
	unsaved,
	landing,
	missing,
	choices,
	choose,
	rest,
	changeRest,
	stale,
	noteChoice,
	busy,
	start,
	discard,
	report,
}: {
	preview: WalletPreview;
	read: (cursor: string, append: boolean, filtered?: boolean) => void;
	onlyUndecided: boolean;
	unsaved: boolean;
	landing: WalletRow | undefined;
	missing: () => void;
	choices: Map<number, WalletDecision>;
	choose: (position: number, value: string) => void;
	rest: "suggested" | "skip";
	changeRest: (rest: "suggested" | "skip") => void;
	stale: boolean;
	/** The long notes still wait for the owner's choice. */
	noteChoice: boolean;
	busy: boolean;
	start: () => void;
	discard: () => void;
	report: (() => void) | undefined;
}) {
	const t = useT();
	const { summary, nextCursor, rows } = preview;
	const list = useRef<HTMLFieldSetElement>(null);
	// A read temporarily disables the controls. Restore lost focus to the switch on a
	// filter change (even for an empty page), or to the first row read on other reads.
	useFocusOnChange(onlyUndecided, () =>
		document.activeElement === document.body
			? list.current?.querySelector<HTMLElement>('[role="switch"]')
			: null,
	);
	useFocusOnChange(landing, () =>
		landing && document.activeElement === document.body
			? list.current?.querySelectorAll<HTMLElement>("article h4")[rows.indexOf(landing)]
			: null,
	);
	return (
		<>
			{report && (
				<Button className="justify-self-start" variant="secondary" disabled={busy} onClick={report}>
					{t("wallet.back")}
				</Button>
			)}
			{unsaved ? <p>{t("wallet.retryHint")}</p> : <Summary preview={preview} />}
			<fieldset ref={list} disabled={busy || stale} className="grid min-w-0 grid-cols-1 gap-3">
				{!unsaved && (
					<Switch
						label={
							<>
								{t("admin.onlyUndecided")} ({summary.undecided})
							</>
						}
						checked={onlyUndecided}
						onCheckedChange={(checked) => read("0", false, checked)}
					/>
				)}
				{!unsaved && !onlyUndecided && summary.total > 0 && (
					<form
						className="flex flex-wrap items-end gap-3"
						onSubmit={(event) => {
							event.preventDefault();
							read(String(Number(new FormData(event.currentTarget).get("position")) - 1), false);
						}}
					>
						<TextField
							type="number"
							label={t("wallet.from")}
							name="position"
							min={1}
							max={summary.total}
							required
							defaultValue={rows[0]?.position}
						/>
						<Button type="submit" variant="secondary">
							{t("wallet.show")}
						</Button>
					</form>
				)}
				{rows.map((row) => {
					const decision = choices.get(row.position);
					return (
						<RecordRow
							key={row.position}
							row={row}
							unsaved={unsaved}
							preview={preview}
							missing={missing}
							value={decision?.action === "merge" ? decision.personId : (decision?.action ?? "")}
							choose={(value) => choose(row.position, value)}
						/>
					);
				})}
				<LoadMore
					autoLoad={false}
					hasMore={nextCursor !== null}
					onLoadMore={() => {
						if (nextCursor) read(nextCursor, true, onlyUndecided);
					}}
				/>
				{!unsaved && (
					<Radios
						label={t("wallet.rest")}
						items={[
							["suggested", t("wallet.suggested")],
							["skip", t("wallet.only")],
						]}
						value={rest}
						change={changeRest}
					/>
				)}
			</fieldset>
			<div className="flex flex-wrap items-center gap-3">
				{stale || noteChoice ? (
					<p role="status" className="text-warning-700">
						{t(noteChoice ? "wallet.pending" : "wallet.stale")}
					</p>
				) : (
					<Save
						label={t("wallet.start")}
						pending={false}
						disabled={busy || (rest === "skip" && !choices.size)}
						onClick={start}
					/>
				)}
				<Button variant="ghost" disabled={busy} onClick={discard}>
					{t("wallet.discard")}
				</Button>
			</div>
		</>
	);
}

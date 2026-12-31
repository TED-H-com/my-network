import { Link } from "wouter";
import { WALLET_EXAMPLES, type WalletStatus } from "../../../shared/wallet.ts";

import { useT } from "../../i18n/index.tsx";
import { Button } from "../../ui/index.ts";
import { wallCardUrl, wallUrl } from "../cards/model.ts";
import { Facts, Save, useResultHeading } from "./common.tsx";

function More({ count }: { count: number }) {
	const t = useT();
	return count > 0 ? <p>{t("wallet.more", { count })}</p> : null;
}
export function WalletResults({
	status,
	review,
	page,
	finish,
	busy,
}: {
	status: WalletStatus;
	review: (position: number, unsaved?: boolean) => void;
	page: (cursor: string) => void;
	finish: () => void;
	busy: boolean;
}) {
	const t = useT();
	const { counts, waiting, undecided } = status;
	const link = "text-brand-700 underline py-3";
	return (
		<>
			<Facts
				rows={[
					...(
						["cardsWithContact", "cardsWaiting", "contactsCreated", "contactsMerged"] as const
					).map((key): [string, number] => [t(`wallet.${key}`), counts[key]]),
					...(["decision", "already_here", "deleted", "blocked", "long_note"] as const).map(
						(key): [string, number] => [t(`wallet.${key}`), counts.skipped[key]],
					),
					[t("wallet.undecided"), counts.undecided],
					[t("wallet.failed"), counts.failed],
				]}
			/>
			{counts.cardsWaiting > 0 && (
				<div>
					<Link className={link} href={wallUrl("draft")}>
						{t("wallet.waiting")}
					</Link>
					<div className="flex flex-wrap gap-x-4">
						{waiting.map(({ position, cardId }) => (
							<Link key={position} className={link} href={wallCardUrl(cardId, "draft")}>
								{t("wallet.row", { position })}
							</Link>
						))}
					</div>
					<More count={counts.cardsWaiting - waiting.length} />
				</div>
			)}
			{counts.undecided > 0 && (
				<div>
					<p>{t("wallet.next")}</p>
					<div className="flex flex-wrap gap-2">
						{undecided.map(({ position }) => (
							<Button
								key={position}
								variant="secondary"
								disabled={busy}
								onClick={() => review(position)}
							>
								{t("wallet.row", { position })}
							</Button>
						))}
					</div>
					<More count={counts.undecided - undecided.length} />
				</div>
			)}
			{counts.failed > 0 && (
				<WalletFailures
					total={counts.failed}
					status={status}
					page={page}
					review={() => review(1, true)}
					busy={busy}
				/>
			)}
			<div className="flex flex-wrap gap-3">
				<Save label={t("wallet.finish")} pending={busy} onClick={finish} />
				<Button variant="secondary" disabled={busy} onClick={() => review(1)}>
					{t("wallet.continue")}
				</Button>
			</div>
		</>
	);
}

export function WalletFailures({
	status,
	total,
	page,
	review,
	busy,
}: {
	status: Pick<WalletStatus, "failed" | "failureOffset" | "nextFailureCursor" | "unsaved">;
	total: number;
	page: (cursor: string) => void;
	review: () => void;
	busy: boolean;
}) {
	const t = useT();
	const { failed, failureOffset, nextFailureCursor, unsaved } = status;
	const heading = useResultHeading(failureOffset);
	return (
		<section className="grid gap-3">
			<h4 ref={heading} tabIndex={-1} className="scroll-mt-20 font-semibold" aria-live="polite">
				{t("wallet.failurePage", {
					first: failureOffset + 1,
					last: failureOffset + failed.length,
					count: total,
				})}
			</h4>
			<div className="flex flex-wrap gap-2">
				{failureOffset > 0 && (
					<Button
						variant="secondary"
						disabled={busy}
						onClick={() => page(String(Math.max(0, failureOffset - WALLET_EXAMPLES)))}
					>
						{t("wallet.previousFailures")}
					</Button>
				)}
				{nextFailureCursor !== null && (
					<Button variant="secondary" disabled={busy} onClick={() => page(nextFailureCursor)}>
						{t("wallet.nextFailures")}
					</Button>
				)}
				{unsaved > 0 && (
					<Button disabled={busy} onClick={review}>
						{t("wallet.reviewUnsaved", { count: unsaved })}
					</Button>
				)}
			</div>
			<ol className="divide-y divide-border">
				{failed.map(({ position, reason, cardId, step }) => (
					<li key={position} className="py-2">
						<p className="text-danger-700">
							{t("wallet.row", { position })} · {t(`wallet.step.${step}`)}
						</p>
						{reason === "wallet_picture_changed" && (
							<p>{t("errors.wallet.wallet_picture_changed")}</p>
						)}
						{reason === "not_found" && <p>{t("errors.notFound")}</p>}
						{reason === "organization_missing" && <p>{t("wallet.missingOrganization")}</p>}
						{cardId && (
							<Link
								className="inline-block py-3 text-brand-700 underline"
								href={`/cards/${cardId}`}
							>
								{t(step === "draft" ? "wallet.openDraft" : "wallet.openConfirmed", {
									position,
								})}
							</Link>
						)}
					</li>
				))}
			</ol>
		</section>
	);
}

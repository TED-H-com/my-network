import { Link } from "wouter";
import type { WalletStatus } from "../../../shared/wallet.ts";
import { errorsZh } from "../../i18n/areas/errors.ts";
import { useT } from "../../i18n/index.tsx";
import { Button } from "../../ui/index.ts";
import { wallCardUrl, wallUrl } from "../cards/model.ts";
import { Facts, Save } from "./common.tsx";

function More({ count }: { count: number }) {
	const t = useT();
	return count > 0 ? <p>{t("wallet.more", { count })}</p> : null;
}
export function WalletResults({
	status,
	review,
	finish,
	busy,
}: {
	status: WalletStatus;
	review: (position: number) => void;
	finish: () => void;
	busy: boolean;
}) {
	const t = useT();
	const { counts, waiting, failed, undecided } = status;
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
				<div>
					{failed.map(({ position, reason, cardId }) => (
						<p key={position} className="text-danger-700">
							{t("wallet.row", { position })} ·{" "}
							{Object.hasOwn(errorsZh.wallet, reason)
								? t(`errors.wallet.${reason as keyof typeof errorsZh.wallet}`)
								: t("wallet.failure")}{" "}
							{cardId && (
								<Link className={link} href={`/cards/${cardId}`}>
									{t("wallet.open")}
								</Link>
							)}
						</p>
					))}
					<More count={counts.failed - failed.length} />
				</div>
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

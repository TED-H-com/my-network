import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CardDetail } from "../../../shared/api.ts";
import { joinBilingual } from "../../../shared/bilingual.ts";
import type { CardDraft, ExtractedIdentity } from "../../../shared/extraction.ts";
import { isCountryCode } from "../../../shared/normalize.ts";
import { type TranslateFn, useT } from "../../i18n/index.tsx";
import { Button, Card, Checkbox, SectionHeader, useToast } from "../../ui/index.ts";
import {
	availableReading,
	contactText,
	fillReading,
	type ReadingProposal,
	readingProposals,
} from "./reading.ts";
import { usePreferences } from "./shared.tsx";

function label(t: TranslateFn, item: ReadingProposal) {
	return [
		item.role !== undefined
			? t("cards.role", { n: item.role + 1 })
			: item.kind && t("cards.shared"),
		t(`cards.${item.field}`),
		item.kind && t(`cards.contacts.${item.kind}`),
		item.script && t(`bilingual.${item.script}Label`),
		item.value,
	]
		.filter(Boolean)
		.join(" · ");
}

function roleDetails(t: TranslateFn, role: ExtractedIdentity) {
	const department = joinBilingual(role.department);
	return [
		t(`cards.orgs.${role.organizationKind}`),
		department && `${t("cards.department")} · ${department}`,
		...role.contacts.map((row) => `${t(`cards.contacts.${row.kind}`)} · ${contactText(row)}`),
	]
		.filter(Boolean)
		.join("\n");
}

interface Props {
	card: CardDetail;
	draft: CardDraft;
	onChange: (value: CardDraft) => void;
}

export function ReadingPanel({ card, draft, onChange }: Props) {
	const reading = useMemo(() => availableReading(card), [card]);
	return reading && <Offers draft={draft} reading={reading} onChange={onChange} />;
}

export function Offers({ draft, reading, onChange }: Omit<Props, "card"> & { reading: CardDraft }) {
	const t = useT();
	const toast = useToast();
	const region = usePreferences()?.defaultRegion;
	const items = useMemo(
		() => (region && isCountryCode(region) ? readingProposals(draft, reading, region) : []),
		[draft, reading, region],
	);
	// A selection belongs only to this plan. A new reading or an edit can change the target role.
	const [checked, setChecked] = useState<ReadingProposal[]>([]);
	const selected = items.filter((item) => checked.includes(item));
	const [dismissed, setDismissed] = useState(false);
	const [result, setResult] = useState<{ count: number; draft: CardDraft }>();
	const status = useRef<HTMLParagraphElement>(null);
	useLayoutEffect(() => {
		if (result) status.current?.focus();
	}, [result]);

	function fill() {
		const next = fillReading(draft, reading, selected);
		if (!next) return void toast.error(t("cards.fillInvalid"));
		onChange(next);
		setChecked([]);
		setResult({ count: selected.length, draft: next });
	}

	return (
		<>
			{items.length > 0 && !dismissed && (
				<Card as="section" aria-label={t("cards.fillEmpty")} tinted className="grid min-w-0 gap-2">
					<SectionHeader title={t("cards.fillEmpty")} />
					{items.map((item) => (
						<Checkbox
							key={item.path}
							className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]"
							label={label(t, item)}
							description={item.newRole && roleDetails(t, item.newRole)}
							checked={checked.includes(item)}
							onCheckedChange={(on) =>
								setChecked(on ? [...selected, item] : selected.filter((row) => row !== item))
							}
						/>
					))}
					<Button disabled={!selected.length} onClick={fill}>
						{t("cards.fillSelected")}
					</Button>
					<Button
						variant="ghost"
						onClick={() => {
							setDismissed(true);
							setResult({ count: 0, draft });
						}}
					>
						{t("cards.dismissReading")}
					</Button>
				</Card>
			)}
			{result?.draft === draft && (
				<p
					role="status"
					aria-live="polite"
					tabIndex={-1}
					ref={status}
					className="text-sm text-ink-secondary"
				>
					{result.count ? t("cards.filled", { count: result.count }) : t("cards.dismissedReading")}
				</p>
			)}
		</>
	);
}

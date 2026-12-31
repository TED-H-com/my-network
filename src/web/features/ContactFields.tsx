import { z } from "zod";
import type { ExtractedContact } from "../../shared/extraction.ts";
import { isTaiwanTollFree } from "../../shared/phone.ts";
import { checkTaxId, cleanTaxId, taxIdContact } from "../../shared/tax-id.ts";
import { CONTACT_KINDS, PHONE_KINDS } from "../../shared/vocab.ts";
import { useT } from "../i18n/index.tsx";
import { Button, Select, TextField } from "../ui/index.ts";

/** The extra choice is available on a new, empty role detail only. */
export function ContactType({
	contact,
	offerTaxId,
	area,
	change,
}: {
	contact: ExtractedContact;
	offerTaxId: boolean;
	area: "cards" | "people";
	change: (patch: Partial<ExtractedContact>) => void;
}) {
	const t = useT();
	const options = CONTACT_KINDS.map((value) => ({
		value,
		label: t(area === "cards" ? `cards.contacts.${value}` : `people.contact.${value}`),
	}));
	const blank = !contact.value && !contact.valueLatin && !contact.label && !contact.extension;
	return (
		<Select
			containerClassName="flex-1 min-w-0"
			label={t(`${area}.kind`)}
			value={contact.kind}
			options={
				offerTaxId && blank ? [...options, { value: "taxId", label: t("cards.taxId") }] : options
			}
			onValueChange={(value) => {
				const kind = CONTACT_KINDS.find((entry) => entry === value);
				if (kind) change({ kind });
				// The list above offers this choice only on a blank role detail.
				else if (value === "taxId") change(taxIdContact(""));
			}}
		/>
	);
}

const TAX_ID_INPUT_LIMIT = 2000;

export function TaxIdField({ value, change }: { value: string; change: (value: string) => void }) {
	const t = useT();
	// An overlong value stays as typed until the owner corrects it.
	const cleaned = z.util.codePointLength(value) > TAX_ID_INPUT_LIMIT ? value : cleanTaxId(value);
	const result = checkTaxId(cleaned);
	return (
		<TextField
			label={t("cards.taxId")}
			inputMode="numeric"
			maxLength={TAX_ID_INPUT_LIMIT}
			value={value}
			onValueChange={change}
			onKeyDown={(event) => {
				// Enter can submit the person form without blurring the input first.
				if (!event.nativeEvent.isComposing && event.key === "Enter" && cleaned !== value)
					change(cleaned);
			}}
			onBlur={() => {
				if (cleaned !== value) change(cleaned);
			}}
			hint={
				value &&
				result !== "ok" && (
					<span className="text-warning-700">
						{t("cards.status.draft")} ·{" "}
						{t(result === "length" ? "cards.taxLength" : "cards.taxCheck")}
					</span>
				)
			}
		/>
	);
}

type LabelProps = { contact: ExtractedContact; change: (label: string) => void };

export function ServiceSuggestion({
	contact,
	region,
	change,
}: LabelProps & { region: string | undefined }) {
	const t = useT();
	if (
		!PHONE_KINDS.includes(contact.kind) ||
		contact.label ||
		contact.extension ||
		!isTaiwanTollFree(contact.value, region)
	)
		return null;
	return (
		<Button
			size="sm"
			variant="ghost"
			className="justify-self-start"
			onClick={() => change(t("cards.serviceLabel"))}
		>
			{t("cards.suggestService")}
		</Button>
	);
}

export function ContactLabel({ contact, change, title }: LabelProps & { title: string }) {
	const t = useT();
	return (
		<div className="min-w-0">
			<TextField label={title} value={contact.label} maxLength={100} onValueChange={change} />
			{PHONE_KINDS.includes(contact.kind) && (
				<div className="flex flex-wrap">
					{[t("cards.workLabel"), t("cards.homeLabel"), t("cards.serviceLabel")].map((label) => (
						<Button size="sm" variant="ghost" key={label} onClick={() => change(label)}>
							{label}
						</Button>
					))}
				</div>
			)}
		</div>
	);
}

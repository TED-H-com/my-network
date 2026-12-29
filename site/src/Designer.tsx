import { Check, Download, ShieldCheck } from "lucide-react";
import { useState } from "react";
import { version } from "../../package.json";
import { digitalCardOf, renderDigitalCard } from "../../src/server/print/digital-card.ts";
import type { CardSvgQuery } from "../../src/shared/api.ts";
import { displayText, joinBilingual } from "../../src/shared/bilingual.ts";
import { CARD_SIZES_MM } from "../../src/shared/card-sizes.ts";
import { CARD_TEMPLATES } from "../../src/shared/cardsvg.ts";
import { AppError } from "../../src/shared/errors.ts";
import type { Identity, PersonDetail } from "../../src/shared/model.ts";
import { UI_LANGUAGES, type UiLanguage } from "../../src/shared/vocab.ts";
import { Button } from "../../src/web/ui/Button.tsx";
import { SegmentedControl } from "../../src/web/ui/SegmentedControl.tsx";
import { Select } from "../../src/web/ui/Select.tsx";
import { TextField } from "../../src/web/ui/TextField.tsx";
import { copy as c, type Translate } from "./copy.ts";
import { people } from "./data/people.ts";
import type { Locale } from "./Screens.tsx";

function download(text: string, filename: string, type: string) {
	const link = document.createElement("a");
	const url = URL.createObjectURL(new Blob([text], { type: `${type};charset=utf-8` }));
	link.href = url;
	link.download = filename;
	link.click();
	setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function selected(records: PersonDetail[], personIndex: number, roleIndex: number) {
	const person = records[personIndex];
	const role = person?.identities[roleIndex];
	if (!person || !role) throw new AppError("internal", "Missing example role");
	return { person, role };
}

function fields(person: PersonDetail, role: Identity) {
	const organization = role.organization?.name;
	const title = role.titles[0]?.title;
	const mobile = role.contacts.find((item) => item.kind === "mobile");
	const email = role.contacts.find((item) => item.kind === "email");
	const address = role.contacts.find((item) => item.kind === "address");
	if (!organization || !title || !mobile || !email || !address)
		throw new AppError("internal", "Incomplete example");
	return [
		[c.nameField, c.local, person.name, "local"],
		[c.nameField, c.latin, person.name, "latin"],
		[c.org, c.local, organization, "local"],
		[c.org, c.latin, organization, "latin"],
		[c.titleField, c.local, title, "local"],
		[c.titleField, c.latin, title, "latin"],
		[c.department, c.local, role.department, "local"],
		[c.department, c.latin, role.department, "latin"],
		[c.mobile, null, mobile, "value"],
		[c.email, null, email, "value"],
		[c.address, c.local, address, "value"],
		[c.address, c.latin, address, "valueLatin"],
	] as const;
}

const colours = ["#1e3a8a", "#11645f", "#334155", "#8d391f", "#592a8e"];

function Palette({
	t,
	accent,
	setAccent,
}: {
	t: Translate;
	accent: string;
	setAccent: (colour: string) => void;
}) {
	return (
		<fieldset className="palette">
			<legend>{t(c.accent)}</legend>
			{colours.map((colour) => (
				<button
					type="button"
					aria-label={`${t(c.accent)} ${colour}`}
					aria-pressed={accent === colour}
					key={colour}
					onClick={() => setAccent(colour)}
				>
					<span style={{ backgroundColor: colour }}>
						{accent === colour && <Check size={18} />}
					</span>
				</button>
			))}
			<input
				type="color"
				aria-label={t(c.custom)}
				value={accent}
				onChange={(e) => setAccent(e.target.value)}
			/>
		</fieldset>
	);
}

function CardPreview({
	t,
	language,
	card,
	payload,
}: Locale & { card: ReturnType<typeof renderDigitalCard>; payload: string }) {
	const { svg, overflow, qr } = card;
	const omitted = Object.entries(c.omissions)
		.filter(([key]) => qr.slice(8).split(",").includes(key))
		.map(([, name]) => t(name));
	return (
		<>
			<div
				className="preview"
				role="img"
				aria-label={t(c.preview)}
				// biome-ignore lint/security/noDangerouslySetInnerHtml: renderCardSvg escapes XML text and validates attributes.
				dangerouslySetInnerHTML={{ __html: svg }}
			/>
			<div aria-live="polite" className="text-sm">
				{overflow.length > 0 && (
					<p className="my-2 text-warning-700">
						{t(c.overflow)} — {overflow.join(" · ")}
					</p>
				)}
				<p className="my-3" data-qr={qr}>
					{qr === "none"
						? t(c.none)
						: qr === "full"
							? t(c.full)
							: `${t(c.reduced)} — ${omitted.join(language === "en" ? ", " : "、")}`}
				</p>
			</div>
			<div className="flex flex-wrap gap-2">
				<Button leadingIcon={Download} onClick={() => download(svg, "card.svg", "image/svg+xml")}>
					{t(c.download)} SVG
				</Button>
				<Button
					leadingIcon={Download}
					variant="secondary"
					onClick={() => download(payload, "contact.vcf", "text/vcard")}
				>
					{t(c.download)} .vcf
				</Button>
			</div>
		</>
	);
}

function CardOutput({
	t,
	language,
	person,
	role,
}: Locale & { person: PersonDetail; role: Identity }) {
	const [template, setTemplate] = useState<CardSvgQuery["template"]>("classic");
	const [script, setScript] = useState<CardSvgQuery["script"]>("both");
	const [size, setSize] = useState<CardSvgQuery["size"]>("90x54");
	const [lang, setLang] = useState<UiLanguage>();
	const [accent, setAccent] = useState("#1e3a8a");
	const options = {
		template,
		script,
		accent,
		size,
		language: lang ?? language,
		productId: `-//My Network//${version}//EN`,
	};
	const card = renderDigitalCard(person, role.id, options);
	const payload = card.qrText || digitalCardOf(person, role.id, options).qrText;
	return (
		<div className="output">
			<div className="customize">
				<div className="controls">
					<SegmentedControl
						ariaLabel={t(c.template)}
						options={CARD_TEMPLATES.map((value) => ({ value, label: t(c[value]) }))}
						value={template}
						onChange={setTemplate}
					/>
					<SegmentedControl
						ariaLabel={t(c.script)}
						options={
							[
								{ value: "both", label: t(c.both) },
								{ value: "local", label: t(c.local) },
								{ value: "latin", label: t(c.latin) },
							] as const
						}
						value={script}
						onChange={setScript}
					/>
					<Select
						label={t(c.language)}
						value={lang ?? language}
						onValueChange={(value) => setLang(UI_LANGUAGES.find((l) => l === value))}
						options={[
							{ value: "zh-TW", label: "繁體中文" },
							{ value: "en", label: "English" },
						]}
					/>
					<Select
						label={t(c.size)}
						value={size}
						onValueChange={(value) => setSize(value as CardSvgQuery["size"])}
					>
						{Object.entries(CARD_SIZES_MM).map(([key, { width, height }]) => (
							<option key={key} value={key}>
								{width} × {height} mm
							</option>
						))}
					</Select>
				</div>
				<Palette t={t} accent={accent} setAccent={setAccent} />
				<CardPreview t={t} language={language} card={card} payload={payload} />
			</div>
			<div className="payload">
				<h3 className="mt-5">{t(card.qrText ? c.payload : c.fallback)}</h3>
				<pre className="mt-2 rounded-control bg-surface p-4 text-xs">{payload}</pre>
			</div>
		</div>
	);
}

export function Designer({ t, language }: Locale) {
	const [records, setRecords] = useState(people);
	const [personIndex, setPerson] = useState(0);
	const [roleIndex, setRole] = useState(0);
	const { person, role } = selected(records, personIndex, roleIndex);
	function edit(index: number, value: string) {
		const next = structuredClone(records);
		const choice = selected(next, personIndex, roleIndex);
		const field = fields(choice.person, choice.role)[index];
		if (!field) return;
		const [, , target, key] = field;
		if ("local" in target) {
			if (key === "local" || key === "latin") target[key] = value;
		} else if (key === "value" || key === "valueLatin") target[key] = value;
		setRecords(next);
	}
	return (
		<section id="designer" className="wash">
			<div className="wrap">
				<h2>{t(c.designer)}</h2>
				<p className="intro">{t(c.try)}</p>
				<div className="designer">
					<div className="editor">
						<div className="selection">
							<Select
								label={t(c.person)}
								value={personIndex}
								onValueChange={(v) => {
									setPerson(Number(v));
									setRole(0);
								}}
							>
								{records.map((record, i) => (
									<option key={record.id} value={i}>
										{joinBilingual(record.name) || t(c.person)}
									</option>
								))}
							</Select>
							<Select label={t(c.role)} value={roleIndex} onValueChange={(v) => setRole(Number(v))}>
								{person.identities.map((item, i) => (
									<option key={item.id} value={i}>
										{(item.organization &&
											displayText(item.organization.name, language === "en" ? "latin" : "local")) ||
											t(c.role)}
									</option>
								))}
							</Select>
						</div>
						<div className="fields">
							{fields(person, role).map(([label, side, target, key], i) => {
								const value =
									"local" in target
										? target[key === "local" ? "local" : "latin"]
										: target[key === "valueLatin" ? "valueLatin" : "value"];
								return (
									<TextField
										key={label.en + side?.en}
										label={side ? `${t(label)} · ${t(side)}` : t(label)}
										autoComplete="off"
										maxLength={"local" in target ? 500 : 2000}
										inputMode={label === c.mobile ? "tel" : label === c.email ? "email" : "text"}
										value={value}
										onValueChange={(v) => edit(i, v)}
									/>
								);
							})}
						</div>
					</div>
					<CardOutput t={t} language={language} person={person} role={role} />
				</div>
				<p className="mt-6 flex items-start gap-2 text-sm text-ink-secondary">
					<ShieldCheck className="shrink-0 text-brand-700" size={20} />
					{t(c.localOnly)}
				</p>
			</div>
		</section>
	);
}

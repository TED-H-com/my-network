import { useQuery } from "@tanstack/react-query";
import { CreditCard } from "lucide-react";
import { useState } from "react";
import {
	cardSvgQuerySchema,
	type ScanSheetQuery,
	scanSheetQuerySchema,
} from "../../../shared/api.ts";
import { AppError } from "../../../shared/errors.ts";
import { queryKeys } from "../../data/keys.ts";
import { cardWarnings, digitalUrls, peopleApi } from "../../data/people.ts";
import { useT, zhTW } from "../../i18n/index.tsx";
import { Button, Checkbox, Dialog, TextField } from "../../ui/index.ts";
import { Choice, FileLink, Problem, useOnline } from "./shared.tsx";

const swatches = ["#1e3a8a", "#115e59", "#334155", "#7c2d12", "#581c87"];
const shape = cardSvgQuerySchema.shape;
type RoleProps = { id: string; role: string; updatedAt: string };

/** Keep the last valid accent in the preview while the owner types a new one. */
function useCardOptions({ id, role, updatedAt }: RoleProps) {
	const [options, set] = useState(() => cardSvgQuerySchema.parse({}));
	const [accent, color] = useState(options.accent);
	const [paper, setPaper] = useState<ScanSheetQuery["paper"]>("A4");
	const [crop, setCrop] = useState(true);
	const [dpi, setDpi] = useState("300");
	const valid = shape.accent.safeParse(accent).success;
	function changeAccent(value: string) {
		color(value);
		if (shape.accent.safeParse(value).success) set({ ...options, accent: value });
	}
	const urls = digitalUrls(id, role, options, Number(dpi), paper, crop);
	return {
		id,
		role,
		updatedAt,
		options,
		set,
		accent,
		valid,
		changeAccent,
		dpi,
		setDpi,
		paper,
		setPaper,
		crop,
		setCrop,
		urls,
	};
}

type CardOptions = ReturnType<typeof useCardOptions>;

function CardActions({ card }: { card: CardOptions }) {
	const t = useT();
	const online = useOnline();
	const { id, role, urls, valid } = card;
	return (
		<>
			{" "}
			<FileLink href={urls.png} disabled={!valid}>
				{t("people.png")}
			</FileLink>
			<FileLink href={urls.svg} disabled={!valid}>
				{t("people.svg")}
			</FileLink>
			<FileLink href={peopleApi.vcard(id, role)}>{t("people.roleVcard")}</FileLink>
			<Button
				disabled={!online || !valid}
				onClick={() => window.open(urls.sheet, "_blank", "noopener,noreferrer")}
			>
				{t("people.sheet")}
			</Button>
		</>
	);
}

function CardPreview({ card }: { card: CardOptions }) {
	const t = useT();
	const { id, updatedAt, urls, options } = card;
	const [broken, setBroken] = useState("");
	const [version, retry] = useState(0);
	const check = useQuery({
		queryKey: [...queryKeys.person(id), "svg", urls.svg, updatedAt, version],
		queryFn: ({ signal }) => cardWarnings(urls.svg, signal),
	});
	const info = check.data;
	const groups = info?.omitted.map((key) =>
		Object.hasOwn(zhTW.people.qr, key) ? t(`people.qr.${key as keyof typeof zhTW.people.qr}`) : key,
	);
	const refresh = () => {
		setBroken("");
		retry(version + 1);
	};
	return (
		<>
			<img
				key={urls.svg + version + updatedAt}
				alt={t("people.preview")}
				src={urls.svg}
				className="mx-auto w-full max-w-md rounded-xl border border-hairline object-contain"
				style={{ aspectRatio: options.size.replace("x", "/") }}
				onError={() => setBroken(urls.svg)}
			/>
			<Problem
				error={
					check.error ??
					(broken === urls.svg ? new AppError("internal", t("common.errorDescription")) : null)
				}
				retry={refresh}
			/>
			<div aria-live="polite" className="space-y-1 text-sm text-warning-700 empty:hidden">
				{info?.noQr && <p>{t("people.noQr")}</p>}
				{!!groups?.length && <p>{t("people.omitted", { groups: groups.join(" / ") })}</p>}
				{!!info?.shortened.length && (
					<p>{t("people.shortened", { text: info.shortened.join(" / ") })}</p>
				)}
			</div>
		</>
	);
}

function LayoutChoices({ card }: { card: CardOptions }) {
	const t = useT();
	const { options, set } = card;
	return (
		<div className="grid gap-3 sm:grid-cols-3">
			<Choice
				label={t("people.template")}
				value={options.template}
				values={shape.template.unwrap().options}
				display={(v) => t(`people.choice.${v}`)}
				change={(template) => set({ ...options, template })}
			/>
			<Choice
				label={t("people.script")}
				value={options.script}
				values={shape.script.unwrap().options}
				display={(v) => t(`people.choice.${v}`)}
				change={(script) => set({ ...options, script })}
			/>
			<Choice
				label={t("people.size")}
				value={options.size}
				values={shape.size.unwrap().options}
				display={(v) => v.replace("x", " × ")}
				change={(size) => set({ ...options, size })}
			/>
		</div>
	);
}

function AccentField({ card }: { card: CardOptions }) {
	const t = useT();
	const { accent, valid, changeAccent } = card;
	return (
		<div className="grid items-end gap-2 sm:grid-cols-2">
			<TextField
				label={t("people.accent")}
				value={accent}
				maxLength={7}
				error={!valid && t("people.hex")}
				onValueChange={changeAccent}
			/>
			<div className="card-swatches flex flex-wrap rounded-xl">
				{swatches.map((value) => (
					<button
						key={value}
						type="button"
						className="grid size-11 cursor-pointer place-items-center rounded-full aria-pressed:ring-2 aria-pressed:ring-inset aria-pressed:ring-brand-500"
						aria-label={`${t("people.accent")} ${value}`}
						aria-pressed={value === accent}
						onClick={() => changeAccent(value)}
					>
						<span className="size-8 rounded-full" style={{ backgroundColor: value }} />
					</button>
				))}
			</div>
		</div>
	);
}

function PrintOptions({ card }: { card: CardOptions }) {
	const t = useT();
	const { dpi, setDpi, paper, setPaper, crop, setCrop } = card;
	return (
		<div className="flex flex-wrap items-end gap-2 border-t border-hairline pt-4">
			<Choice label={t("people.dpi")} value={dpi} values={["300", "600"]} change={setDpi} />

			<Choice
				label={t("people.paper")}
				value={paper}
				values={scanSheetQuerySchema.shape.paper.unwrap().options}
				change={setPaper}
			/>
			<Checkbox label={t("people.crop")} checked={crop} onCheckedChange={setCrop} />
		</div>
	);
}

function Options({ close, ...props }: RoleProps & { close: () => void }) {
	const t = useT();
	const card = useCardOptions(props);
	const { options, set } = card;
	return (
		<Dialog
			open
			title={t("people.digital")}
			onClose={close}
			size="lg"
			footer={<CardActions card={card} />}
		>
			<div className="grid gap-4 [overflow-wrap:anywhere]">
				<CardPreview card={card} />
				<LayoutChoices card={card} />
				<AccentField card={card} />
				<Checkbox
					label={t("people.withPhoto")}
					checked={options.photo === "1"}
					onCheckedChange={(v) => set({ ...options, photo: v ? "1" : "0" })}
				/>
				<PrintOptions card={card} />
			</div>
		</Dialog>
	);
}

export function DigitalCard(props: RoleProps) {
	const [open, set] = useState(false);
	const t = useT();
	const online = useOnline();
	return (
		<div className="flex flex-wrap items-center gap-1">
			<Button
				size="sm"
				variant="secondary"
				disabled={!online}
				leadingIcon={CreditCard}
				onClick={() => set(true)}
			>
				{t("people.digital")}
			</Button>
			<FileLink href={peopleApi.vcard(props.id, props.role)}>{t("people.roleVcard")}</FileLink>
			{open && <Options {...props} close={() => set(false)} />}
		</div>
	);
}

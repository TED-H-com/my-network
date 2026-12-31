import { useQuery } from "@tanstack/react-query";
import { CreditCard } from "lucide-react";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import {
	cardSvgQuerySchema,
	type ScanSheetQuery,
	scanSheetQuerySchema,
} from "../../../shared/api.ts";
import { joinBilingual } from "../../../shared/bilingual.ts";
import { AppError } from "../../../shared/errors.ts";
import type { PersonDetail } from "../../../shared/model.ts";
import { queryKeys } from "../../data/keys.ts";
import { cardWarnings, digitalUrls, peopleApi, roleVCard } from "../../data/people.ts";
import { useT, zhTW } from "../../i18n/index.tsx";
import { Button, Checkbox, Dialog, TextField } from "../../ui/index.ts";
import { roleLabel, shareRoles } from "./model.ts";
import { Choice, FileLink, Problem, useOnline } from "./shared.tsx";

const swatches = ["#1e3a8a", "#115e59", "#334155", "#7c2d12", "#581c87"];
const shape = cardSvgQuerySchema.shape;
type RoleProps = { person: PersonDetail; role: string };

/** Keep the last valid accent in the preview while the owner types a new one. */
function useCardOptions({ person, role }: RoleProps) {
	const { id, updatedAt } = person;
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
	const [version, retry] = useState(0);
	const check = useQuery({
		queryKey: [...queryKeys.person(id), "svg", urls.svg, updatedAt, version],
		queryFn: ({ signal }) => cardWarnings(urls.svg, signal),
	});
	return {
		id,
		role,
		updatedAt,
		name: joinBilingual(person.name),
		check,
		version,
		retry,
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

function ManualCopy({ text, close }: { text: string; close: () => void }) {
	const t = useT();
	const area = useRef<HTMLTextAreaElement>(null);
	useLayoutEffect(() => {
		area.current?.focus();
		area.current?.select();
	}, []);
	return (
		<Dialog
			open
			title={t("people.manualVcard")}
			description={t("people.manualHint")}
			onClose={close}
		>
			<textarea
				ref={area}
				aria-label={t("people.manualVcard")}
				className="w-full rounded-lg border border-control-border p-2 text-sm"
				rows={10}
				readOnly
				value={text}
			/>
		</Dialog>
	);
}

function shareableFile(text: string, name: string) {
	const file = new File([text], `${name}.vcf`, { type: "text/vcard" });
	return navigator.canShare?.({ files: [file] }) ? file : null;
}

function VCardActions({ card }: { card: CardOptions }) {
	const t = useT();
	const { id, role, updatedAt, name } = card;
	// Prepare the public download while the dialog is open. Both browser APIs can then
	// run directly in the button gesture, even on a slow connection.
	const { data, error, refetch } = useQuery({
		queryKey: [...queryKeys.person(id), "vcf", role, updatedAt],
		queryFn: ({ signal }) => roleVCard(id, role, signal),
		gcTime: 0,
	});
	const file = useMemo(
		() => data && shareableFile(data, name || t("people.unnamed")),
		[data, name, t],
	);
	const [manual, setManual] = useState("");
	const [copied, setCopied] = useState(false);
	const [failed, setFailed] = useState(false);
	async function copy(text: string) {
		setCopied(false);
		try {
			await navigator.clipboard.writeText(text);
			setCopied(true);
		} catch {
			setManual(text);
		}
	}
	async function share(file: File) {
		setFailed(false);
		try {
			await navigator.share({ files: [file] });
		} catch (error) {
			if (!(error instanceof Error && error.name === "AbortError")) setFailed(true);
		}
	}
	return (
		<>
			<Button
				variant="secondary"
				size="sm"
				disabled={!data}
				onClick={(event) => {
					event.currentTarget.focus();
					if (data) void copy(data);
				}}
			>
				{t("people.copyVcard")}
			</Button>
			{file && (
				<Button variant="secondary" size="sm" onClick={() => share(file)}>
					{t("people.share")}
				</Button>
			)}
			<span className="text-sm empty:sr-only" aria-live="polite">
				{copied && t("people.copiedVcard")}
			</span>
			{failed && (
				<p className="text-danger-700" role="alert">
					{t("people.shareFailed")}
				</p>
			)}
			{manual && <ManualCopy text={manual} close={() => setManual("")} />}
			<Problem error={error} retry={refetch} />
		</>
	);
}

function CardActions({ card }: { card: CardOptions }) {
	const t = useT();
	const online = useOnline();
	const { id, role, urls, valid, check } = card;
	const info = check.data;
	const groups = info?.omitted.map((key) =>
		Object.hasOwn(zhTW.people.qr, key) ? t(`people.qr.${key as keyof typeof zhTW.people.qr}`) : key,
	);
	const noQr = !info || info.noQr;
	return (
		<div className="space-y-2 border-t border-hairline pt-4">
			<div className="flex flex-wrap items-center gap-2">
				<FileLink href={peopleApi.vcard(id, role)}>{t("people.roleVcard")}</FileLink>
				<VCardActions card={card} />
			</div>
			<div className="flex flex-wrap items-center gap-2">
				<FileLink href={urls.qrPng} disabled={noQr}>
					{t("people.qrPng")}
				</FileLink>
				<FileLink href={urls.qrSvg} disabled={noQr}>
					{t("people.qrSvg")}
				</FileLink>
			</div>
			<div aria-live="polite" className="text-sm text-warning-700 empty:hidden">
				{info?.noQr && <p>{t("people.noQr")}</p>}
				{!!groups?.length && <p>{t("people.omitted", { groups: groups.join(" / ") })}</p>}
			</div>
			<div className="flex flex-wrap items-center gap-2">
				<FileLink href={urls.png} disabled={!valid}>
					{t("people.png")}
				</FileLink>
				<FileLink href={urls.svg} disabled={!valid}>
					{t("people.svg")}
				</FileLink>
				<Button
					disabled={!online || !valid}
					onClick={() => window.open(urls.sheet, "_blank", "noopener,noreferrer")}
				>
					{t("people.sheet")}
				</Button>
			</div>
		</div>
	);
}

function CardPreview({ card }: { card: CardOptions }) {
	const t = useT();
	const { updatedAt, urls, options, check, version, retry } = card;
	const [broken, setBroken] = useState("");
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
				actionError={null}
				error={
					check.error ??
					(broken === urls.svg ? new AppError("internal", t("common.errorDescription")) : null)
				}
				retry={refresh}
			/>
		</>
	);
}

function Overflow({ card }: { card: CardOptions }) {
	const t = useT();
	const info = card.check.data;
	return (
		<div aria-live="polite" className="space-y-1 text-sm text-warning-700 empty:hidden">
			{!!info?.shortened.length && (
				<p>{t("people.shortened", { text: info.shortened.join(" / ") })}</p>
			)}
		</div>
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
		<Dialog open title={t("people.digital")} onClose={close} size="lg">
			<div className="grid gap-4 [overflow-wrap:anywhere]">
				<CardPreview card={card} />
				<CardActions card={card} />
				<Overflow card={card} />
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
			<FileLink href={peopleApi.vcard(props.person.id, props.role)}>
				{t("people.roleVcard")}
			</FileLink>
			{open && <Options {...props} close={() => set(false)} />}
		</div>
	);
}

export function ShareFromCard({
	person,
	cardId,
	close,
}: {
	person: PersonDetail;
	cardId: string;
	close: () => void;
}) {
	const t = useT();
	const [choice, choose] = useState("");
	const { roles, direct } = shareRoles(person.identities, cardId);
	const role = direct ?? roles.find((row) => row.id === choice);
	if (role) return <Options key={role.id} person={person} role={role.id} close={close} />;
	return (
		<Dialog open title={t("people.pickRole")} onClose={close}>
			<div className="grid gap-2 wrap-anywhere">
				{roles.length === 0 && <p>{t("people.noRoles")}</p>}
				{roles.map((role) => (
					<Button key={role.id} variant="secondary" onClick={() => choose(role.id)}>
						{roleLabel(t, role, person.identities.indexOf(role))}
					</Button>
				))}
			</div>
		</Dialog>
	);
}

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type RefObject, useId, useLayoutEffect, useRef, useState } from "react";
import { Link } from "wouter";
import { SIGNATURE_LIMIT } from "../../../shared/api.ts";
import { joinBilingual } from "../../../shared/bilingual.ts";
import type { PersonDetail } from "../../../shared/model.ts";
import { ApiError } from "../../data/client.ts";
import { errorText } from "../../data/errors.ts";
import { queryKeys } from "../../data/keys.ts";
import { peopleApi } from "../../data/people.ts";
import { languageOptions, useLanguage, useT } from "../../i18n/index.tsx";
import {
	Button,
	Dialog,
	Select,
	TextArea,
	TextField,
	useConfirm,
	useToast,
} from "../../ui/index.ts";
import { LetterWording } from "./LetterWording.tsx";
import {
	type Letter,
	letterBody,
	letterTemplate,
	mailtoLink,
	publicSignature,
	recipients,
	resetField,
	senderRoles,
} from "./letter.ts";
import { Loading, Problem } from "./shared.tsx";

const historyKey = [...queryKeys.settings, "followup-signatures"];

function useSignatures() {
	const client = useQueryClient();
	const toast = useToast();
	const history = useQuery({ queryKey: historyKey, queryFn: peopleApi.signatures, staleTime: 0 });
	const update = useMutation({
		scope: { id: "followup-signatures" },
		mutationFn: peopleApi.updateSignatures,
		onSuccess: async (data) => {
			await client.cancelQueries({ queryKey: historyKey });
			client.setQueryData(historyKey, data);
		},
		onError: (error) => {
			if (error instanceof ApiError && error.reason === "signatures_unreadable") {
				// The row may have changed since the composer opened.
				void client.invalidateQueries({ queryKey: historyKey });
			}
			toast.error((t) => errorText(t, error));
		},
	});
	return { history, update };
}

export function FollowupLetter({ person, close }: { person: PersonDetail; close: () => void }) {
	const t = useT();
	const heading = useRef<HTMLHeadingElement>(null);
	const self = useQuery({ queryKey: queryKeys.self, queryFn: peopleApi.self });
	return (
		<Dialog
			open
			onClose={close}
			title={t("people.writeLetter")}
			titleRef={heading}
			size="lg"
			className="max-sm:fixed! max-sm:inset-0! max-sm:h-dvh max-sm:max-h-none! max-sm:rounded-none!"
		>
			{self.data ? (
				<Composer heading={heading} person={person} owner={self.data.person} />
			) : (
				<Loading query={self} />
			)}
		</Dialog>
	);
}

function Composer({
	person,
	owner,
	heading,
}: {
	person: PersonDetail;
	owner: PersonDetail | null;
	heading: RefObject<HTMLHeadingElement | null>;
}) {
	const subject = useRef<HTMLInputElement>(null);
	const t = useT();
	const toast = useToast();
	const confirm = useConfirm();
	const { history, update } = useSignatures();
	const unreadable = history.data && "unreadable" in history.data;
	const signatures = history.data && "signatures" in history.data ? history.data.signatures : [];
	const ui = useLanguage();
	const [language, setLanguage] = useState(ui.language);
	const [addresses] = useState(() => recipients(person));
	const [to, setTo] = useState(addresses[0]?.value ?? "");
	const address = addresses.find((option) => option.value === to);
	const roles = senderRoles(owner);
	const [sender, setSender] = useState(roles[0]?.id ?? "");
	const role = roles.find((r) => r.id === sender);
	const meetings = person.cards.filter((card) => card.occasion.trim());
	const [meetingId, setMeetingId] = useState("");
	const [edits, setEdits] = useState<Partial<Letter>>({});
	const letter = letterTemplate(
		person,
		language,
		owner && role ? publicSignature(owner.name, role, language) : "",
		edits,
		meetingId,
	);
	const signature = letter.signature.trim();
	const invalid = signature.length > SIGNATURE_LIMIT;
	const href = invalid ? null : mailtoLink(address?.href, letter);
	const hint = useId();
	const [manual, setManual] = useState<{ text: string }>();
	const selection = useRef<HTMLTextAreaElement>(null);
	useLayoutEffect(() => {
		if (manual) {
			selection.current?.focus();
			selection.current?.select();
		}
	}, [manual]);

	function remember() {
		if (signature && !unreadable) update.mutate(signature);
	}
	async function copy(part: "subject" | "message") {
		const text = part === "subject" ? letter.subject : letterBody(letter);
		if (part === "message") remember();
		try {
			await navigator.clipboard.writeText(text);
			setManual(undefined);
			toast.success((tr) => tr("admin.copied"));
		} catch {
			setManual({ text });
			toast.info((tr) => tr("admin.manualCopy"));
		}
	}
	function field(key: keyof Letter) {
		const label = t(`people.letter.${key}`);
		const props = {
			label,
			lang: language,
			value: letter[key],
			onValueChange: (value: string) => setEdits((prev) => ({ ...prev, [key]: value })),
		};
		return (
			<div className="relative">
				{key === "subject" ? (
					<TextField ref={subject} {...props} />
				) : (
					<TextArea
						{...props}
						rows={key === "message" ? 8 : 5}
						error={key === "signature" && invalid ? t("people.letter.signatureLimit") : undefined}
					/>
				)}
				{edits[key] !== undefined && (
					<Button
						variant="ghost"
						size="sm"
						className="absolute -top-4 right-0 text-brand-700"
						aria-label={`${t("people.letter.reset")} ${label}`}
						onClick={() => setEdits((prev) => resetField(prev, key))}
					>
						{t("people.letter.reset")}
					</Button>
				)}
			</div>
		);
	}

	return (
		<div className="space-y-5 wrap-anywhere">
			<Select
				label={t("people.letter.to")}
				value={to}
				onValueChange={setTo}
				options={[...addresses, { value: "", label: t("people.letter.none") }]}
			/>
			<div className="grid gap-4 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
				{roles.length ? (
					<Select
						label={t("people.letter.sendAs")}
						value={sender}
						onValueChange={setSender}
						options={roles.map((r, i) => ({
							value: r.id,
							label: [
								t("people.role", { n: i + 1 }),
								r.organization && joinBilingual(r.organization.name),
								joinBilingual(r.department),
								!r.isCurrent && t("people.past"),
							]
								.filter(Boolean)
								.join(" · "),
						}))}
					/>
				) : (
					<p className="text-sm">
						{t("people.letter.missing")}{" "}
						<Link className="inline-flex min-h-11 items-center text-brand-700 underline" to="/me">
							{t("people.letter.cards")}
						</Link>
					</p>
				)}
				<Select
					label={t("people.letter.language")}
					value={language}
					onValueChange={(value) => setLanguage(value === "en" ? "en" : "zh-TW")}
					options={languageOptions(t)}
				/>
			</div>
			{meetings.length > 0 && (
				<Select
					label={t("people.letter.mention")}
					value={meetingId}
					placeholder={t("people.letter.omit")}
					onValueChange={setMeetingId}
					options={meetings.map((card) => ({
						value: card.id,
						label: [card.occasion, card.receivedDate].filter(Boolean).join(" · "),
					}))}
				/>
			)}
			{field("subject")}
			{field("message")}
			<LetterWording
				draft={{ language, subject: letter.subject, message: letter.message }}
				heading={heading}
				apply={(wording) => {
					setEdits((prev) => ({ ...prev, ...wording }));
					subject.current?.focus();
				}}
			/>
			{field("signature")}
			{unreadable ? (
				<p role="alert" className="text-sm text-danger-700">
					{t("people.letter.unreadable")}
				</p>
			) : (
				<p className="text-sm text-ink-secondary">{t("people.letter.hint")}</p>
			)}
			<Problem error={history.error} retry={history.refetch} />
			{(unreadable || signatures.length > 0) && (
				<div className="flex flex-wrap items-end gap-2">
					{signatures.length > 0 && (
						<Select
							label={t("people.letter.earlier")}
							containerClassName="min-w-0 flex-1 basis-52"
							value=""
							placeholder="—"
							options={signatures.map((text) => ({ label: text, value: text }))}
							onValueChange={(text) => {
								if (text) setEdits((prev) => ({ ...prev, signature: text }));
							}}
						/>
					)}
					<Button
						variant="ghost"
						size="sm"
						disabled={update.isPending}
						onClick={async () => {
							if (
								await confirm({
									title: t("people.letter.clear"),
									description: t("people.letter.confirm"),
									tone: "danger",
								})
							)
								update.mutate(null);
						}}
					>
						{t("people.letter.clear")}
					</Button>
				</div>
			)}
			<div className="flex flex-wrap gap-2 border-t border-hairline pt-4">
				{href ? (
					<a
						href={href}
						onClick={remember}
						className="inline-flex min-h-11 items-center justify-center rounded-[var(--radius-control)] bg-brand-700 px-4 py-2.5 font-medium text-white hover:bg-brand-900"
					>
						{t("people.letter.open")}
					</a>
				) : (
					<Button disabled aria-describedby={hint}>
						{t("people.letter.open")}
					</Button>
				)}
				<Button variant="secondary" onClick={() => copy("subject")}>
					{t("people.letter.copySubject")}
				</Button>
				<Button variant="secondary" disabled={invalid} onClick={() => copy("message")}>
					{t("people.letter.copyMessage")}
				</Button>
			</div>
			{!href && (
				<p id={hint} className="text-sm text-ink-secondary">
					{t(
						invalid
							? "people.letter.signatureLimit"
							: address
								? "people.letter.tooLong"
								: "people.letter.noRecipient",
					)}
				</p>
			)}
			{manual && (
				<TextArea ref={selection} label={t("people.letter.manual")} readOnly value={manual.text} />
			)}
		</div>
	);
}

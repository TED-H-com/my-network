import {
	createContext,
	type ReactNode,
	useCallback,
	useContext,
	useId,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { type ErrorMessages, errorText } from "../../data/errors.ts";
import { gapAfter, useT } from "../../i18n/index.tsx";
import { Button, Card, useToast } from "../../ui/index.ts";
import { Alert } from "../../ui/recoveryFocus.tsx";
import { fieldLabel } from "./logic.ts";
import { linkStyle } from "./Shared.tsx";

type Correction = { personId: string; name: string; path: string; value: string };
type Notice = Correction | { name: string; error: Error; messages: ErrorMessages | undefined };
const NoticeContext = createContext<((id: string, notice: Notice | null) => void) | null>(null);

// Keep the editor and inline error in charge while they're on screen. The request can
// settle on either side of removal, so both cleanup and a late response can publish.
export function useReviewNotice() {
	const publish = useContext(NoticeContext);
	const id = useId();
	const current = useRef<Notice | null>(null);
	const visible = useRef(true);
	useLayoutEffect(() => {
		visible.current = true;
		// Activity reconnects the same editor after sign-in.
		if (current.current) publish?.(id, null);
		return () => {
			visible.current = false;
			if (current.current) publish?.(id, current.current);
		};
	}, [id, publish]);
	return (notice: Notice | null) => {
		current.current = notice;
		if (!visible.current) publish?.(id, notice);
	};
}

function KeptCorrection({
	draft,
	allFieldsLoaded,
}: {
	draft: Correction;
	allFieldsLoaded: boolean;
}) {
	// A filter or page boundary can hide an open question. Later filter changes
	// don't tell us why this editor originally disappeared.
	const [answered] = useState(allFieldsLoaded);
	const t = useT();
	const toast = useToast();
	const text = useRef<HTMLSpanElement>(null);
	async function copy() {
		try {
			await navigator.clipboard.writeText(draft.value);
			toast.success((translate) => translate("admin.copied"));
		} catch {
			if (text.current) window.getSelection()?.selectAllChildren(text.current);
			toast.info((translate) => translate("admin.manualCopy"));
		}
	}
	return (
		<>
			<p>{t(answered ? "overview.answeredElsewhere" : "overview.questionHidden")}</p>
			<p>
				{draft.name || t("overview.unnamed")} · {fieldLabel(draft.path, t)}
			</p>
			<p>
				{t("overview.yourCorrection")}
				{gapAfter(t("overview.yourCorrection"))}
				<span ref={text} className="whitespace-pre-wrap font-semibold select-all">
					{draft.value}
				</span>
			</p>
			<Button size="sm" variant="secondary" onClick={copy}>
				{t("admin.copy")}
			</Button>
			<a className={linkStyle} href={`/people/${draft.personId}`} target="_blank" rel="noreferrer">
				{t("overview.openContact")}
			</a>
		</>
	);
}

export function ReviewNotices({
	children,
	allFieldsLoaded,
}: {
	children: ReactNode;
	allFieldsLoaded: boolean;
}) {
	const t = useT();
	const [notices, setNotices] = useState(new Map<string, Notice>());
	const publish = useCallback((id: string, notice: Notice | null) => {
		setNotices((previous) => {
			const next = new Map(previous);
			if (notice) next.set(id, notice);
			else next.delete(id);
			return next;
		});
	}, []);
	return (
		<NoticeContext value={publish}>
			{Array.from(notices, ([id, notice]) => (
				<Alert key={id} actionError={"error" in notice ? notice.error : null}>
					<Card padding="sm" className="flex flex-wrap items-center gap-2 text-sm [&>p]:w-full">
						{"error" in notice ? (
							<>
								<strong className="text-danger-700">
									{t("overview.answerFailed", { name: notice.name || t("overview.unnamed") })}
								</strong>
								<p>{errorText(t, notice.error, notice.messages)}</p>
							</>
						) : (
							<KeptCorrection draft={notice} allFieldsLoaded={allFieldsLoaded} />
						)}
						<Button className="ml-auto" size="sm" variant="ghost" onClick={() => publish(id, null)}>
							{t("overview.dismissNotice")}
						</Button>
					</Card>
				</Alert>
			))}
			{children}
		</NoticeContext>
	);
}

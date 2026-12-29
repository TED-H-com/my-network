import { AlertCircle, CheckCircle2, Info, X } from "lucide-react";
import {
	createContext,
	type ReactNode,
	useCallback,
	useContext,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { type TranslateFn, toHtmlLang, useLanguage, useT } from "../i18n/index.tsx";
import { hasOpenDialog, pageHeading, subscribeDialogs } from "./focus.ts";
import { cx } from "./helpers.tsx";

export type ToastVariant = "info" | "success" | "error";

type ToastMessage = ReactNode | ((t: TranslateFn, count: number) => ReactNode);

export interface ToastAction {
	readonly label: string | ((t: TranslateFn) => string);
	readonly onClick: () => void;
}

export interface ToastInput {
	/** Opt in only for identical, persistent information with a shared ID. */
	readonly countRepeats?: boolean;
	readonly id?: string | undefined;
	readonly message: ToastMessage;
	readonly variant?: ToastVariant | undefined;
	readonly durationMs?: number | undefined;
	readonly action?: ToastAction | undefined;
}

export interface ToastProps {
	readonly onSeen?: (() => void) | undefined;
	readonly onArrival?: (row: HTMLDivElement) => void;
	readonly count?: number | undefined;
	readonly lang?: string | undefined;
	readonly durationMs?: number | undefined;
	readonly id: string;
	readonly message: ToastMessage;
	readonly variant?: ToastVariant | undefined;
	readonly action?: ToastAction | undefined;
	readonly onDismiss: (id: string) => void;
}

const VARIANT_STYLES: Readonly<
	Record<ToastVariant, { readonly border: string; readonly iconColor: string }>
> = {
	info: { border: "border-hairline", iconColor: "text-brand-500" },
	success: { border: "border-success-200", iconColor: "text-success-700" },
	error: { border: "border-danger-200", iconColor: "text-danger-600" },
};

function reveal(row: HTMLDivElement) {
	row.scrollIntoView({ block: "nearest" });
}

export function Toast({
	onArrival = reveal,
	onSeen,
	count = 1,
	lang,
	id,
	message,
	variant = "info",
	action,
	onDismiss,
	durationMs = 0,
}: ToastProps) {
	const t = useT();
	const root = useRef<HTMLDivElement>(null);
	const remaining = useRef(durationMs);
	const shownCount = useRef(0);
	useLayoutEffect(() => {
		// Reveal arrivals without moving focus or resetting the scroll position on sign-in.
		if (shownCount.current === count) return;
		shownCount.current = count;
		if (root.current) onArrival(root.current);
	}, [count, onArrival]);

	const [visible, setVisible] = useState(false);
	const [hovered, setHovered] = useState(false);
	const [focused, setFocused] = useState(false);
	useLayoutEffect(() => {
		const row = root.current;
		if (!row || durationMs <= 0) return;
		let inView = false;
		const update = () => setVisible(inView && !document.hidden && !hasOpenDialog());
		// Ignore subpixel rounding at the edge of the scrollable stack.
		const threshold = 0.99;
		const observer = new IntersectionObserver(
			(entries) => {
				inView = (entries.at(-1)?.intersectionRatio ?? 0) >= threshold;
				update();
			},
			{ threshold },
		);
		// A sheet can cover an intersecting row. Get a fresh measurement after the last
		// dialog closes, including when Activity reconnects without a blur or pointerleave.
		const checkVisibility = () => {
			observer.disconnect();
			inView = false;
			setVisible(false);
			if (hasOpenDialog()) return;
			setHovered(row.matches(":hover"));
			setFocused(row.contains(document.activeElement));
			observer.observe(row);
		};
		checkVisibility();
		const unsubscribe = subscribeDialogs(checkVisibility);
		document.addEventListener("visibilitychange", update);
		return () => {
			unsubscribe();
			observer.disconnect();
			document.removeEventListener("visibilitychange", update);
		};
	}, [durationMs]);

	useLayoutEffect(() => {
		if (visible) onSeen?.();
	}, [visible, onSeen]);

	useLayoutEffect(() => {
		if (durationMs <= 0 || !visible || hovered || focused) return;
		const start = performance.now();
		const timer = setTimeout(() => onDismiss(id), remaining.current);
		return () => {
			clearTimeout(timer);
			remaining.current = Math.max(0, remaining.current - (performance.now() - start));
		};
	}, [id, durationMs, onDismiss, visible, hovered, focused]);

	// Also covers replacement and eviction when the notification stack is full.
	useLayoutEffect(() => {
		const toast = root.current;
		return () => {
			if (toast?.contains(document.activeElement)) pageHeading()?.focus();
		};
	}, []);
	const style = VARIANT_STYLES[variant];
	const Icon = variant === "success" ? CheckCircle2 : variant === "error" ? AlertCircle : Info;

	return (
		<div
			ref={root}
			data-toast-id={id}
			onPointerEnter={() => setHovered(true)}
			onPointerLeave={() => setHovered(false)}
			onFocusCapture={() => setFocused(true)}
			onBlurCapture={(event) => {
				if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false);
			}}
			role={variant === "error" ? "alert" : "status"}
			className={cx(
				"pointer-events-auto flex w-full shrink-0 items-center gap-3 rounded-[var(--radius-card)]",
				"border bg-surface px-4 py-3 text-sm text-ink-primary shadow-[var(--shadow-overlay)]",
				style.border,
			)}
		>
			<Icon aria-hidden="true" className={cx("size-5 shrink-0", style.iconColor)} />
			<div
				className="min-w-0 flex-1 leading-snug"
				lang={typeof message === "function" ? undefined : lang}
			>
				{typeof message === "function" ? message(t, count) : message}
			</div>
			{action !== undefined && (
				<button
					type="button"
					lang={typeof action.label === "string" ? lang : undefined}
					onClick={() => {
						action.onClick();
						onDismiss(id);
					}}
					className={cx(
						"inline-flex min-h-9 shrink-0 items-center rounded-lg bg-surface-tint px-3 py-1.5",
						"text-xs font-semibold text-brand-700 hover:bg-brand-100 transition-colors cursor-pointer",
					)}
				>
					{typeof action.label === "function" ? action.label(t) : action.label}
				</button>
			)}
			<button
				type="button"
				aria-label={t("common.close")}
				title={t("common.close")}
				onClick={() => onDismiss(id)}
				className={cx(
					"inline-flex size-8 shrink-0 items-center justify-center rounded-lg",
					"text-ink-tertiary hover:bg-surface-muted hover:text-ink-primary transition-colors cursor-pointer",
				)}
			>
				<X aria-hidden="true" className="size-4" />
			</button>
		</div>
	);
}

interface StoredToast {
	readonly seen?: boolean;
	readonly count?: number | undefined;
	readonly lang: string;
	readonly key: number;
	readonly id: string;
	readonly message: ToastMessage;
	readonly variant: ToastVariant;
	readonly durationMs: number;
	readonly action?: ToastAction | undefined;
}

/** An error that offers an action stays until it is closed. Other notices keep their timing. */
export function toastDuration({ variant, durationMs, action }: ToastInput) {
	return variant === "error" && action ? 0 : (durationMs ?? 4500);
}

const TIMED_LIMIT = 5;
/** Shown and waiting together, so a burst behind a sheet or in a hidden tab stays short. */
const QUEUE_LIMIT = 10;

/** Waiting rows have no live-region entry or timer until a slot opens. */
export function displayedToasts<T extends Pick<StoredToast, "durationMs">>(queue: readonly T[]) {
	let timed = 0;
	return queue.filter((item) => !item.durationMs || ++timed <= TIMED_LIMIT);
}

export function queueToast<T extends Pick<StoredToast, "id" | "durationMs" | "count" | "seen">>(
	previous: readonly T[],
	next: T,
	focusedId?: string,
): T[] {
	// Update the existing text node once, preserving focus on its Close button.
	if (next.count !== undefined) {
		const repeated = previous.find((item) => item.id === next.id);
		if (repeated?.count !== undefined) {
			const updated = { ...repeated, count: repeated.count + 1 };
			return previous.map((item) => (item === repeated ? updated : item));
		}
	}
	const others = previous.filter((item) => item.id !== next.id);
	// Preserve the order of waiting arrivals. A persistent notice can always appear
	// even if every timed row is protected.
	const timed = others.filter((item) => item.durationMs);
	if (timed.length >= TIMED_LIMIT) {
		const removable = timed.filter((item) => item.id !== focusedId);
		// An unseen row waits its turn. Only a full queue makes the oldest give way to a timed arrival.
		const full = next.durationMs && timed.length >= QUEUE_LIMIT;
		const oldest = removable.find((item) => item.seen) ?? (full ? removable[0] : undefined);
		if (oldest) others.splice(others.indexOf(oldest), 1);
	}
	return [...others, next];
}

export interface ToastController {
	readonly showToast: (input: ToastInput) => string;
	readonly info: (
		message: ToastMessage,
		options?: Omit<ToastInput, "message" | "variant">,
	) => string;
	readonly success: (
		message: ToastMessage,
		options?: Omit<ToastInput, "message" | "variant">,
	) => string;
	readonly error: (
		message: ToastMessage,
		options?: Omit<ToastInput, "message" | "variant">,
	) => string;
	readonly dismissToast: (id: string) => void;
}

const ToastContext = createContext<ToastController | null>(null);

export interface ToastProviderProps {
	readonly children: ReactNode;
}

export function ToastProvider({ children }: ToastProviderProps) {
	const t = useT();
	const { language } = useLanguage();
	const [toasts, setToasts] = useState<readonly StoredToast[]>([]);
	const counterRef = useRef(0);
	const pending = useRef<HTMLDivElement | null>(null);

	// Only the latest reveal needs to wait for both pointer and keyboard to leave.
	const onArrival = useCallback((row: HTMLDivElement) => {
		pending.current = null;
		if (row.parentElement?.matches(":hover, :focus-within")) {
			pending.current = row;
			return;
		}
		reveal(row);
	}, []);

	function revealPending() {
		const row = pending.current;
		if (row?.isConnected) onArrival(row);
	}

	const dismissToast = useCallback((id: string) => {
		setToasts((prev) => prev.filter((item) => item.id !== id));
	}, []);

	function markSeen(key: number) {
		setToasts((prev) => prev.map((item) => (item.key === key ? { ...item, seen: true } : item)));
	}

	const showToast = useCallback(
		(input: ToastInput): string => {
			counterRef.current += 1;
			const id = input.id ?? `toast-${counterRef.current}`;
			const variant = input.variant ?? "info";
			const durationMs = toastDuration({ ...input, variant });

			const nextToast: StoredToast = {
				key: counterRef.current,
				lang: toHtmlLang(language),
				count:
					input.countRepeats && variant === "info" && !durationMs && !input.action ? 1 : undefined,
				id,
				message: input.message,
				variant,
				durationMs,
				action: input.action,
			};

			const focusedId =
				document.activeElement?.closest<HTMLElement>("[data-toast-id]")?.dataset.toastId;
			setToasts((prev) => queueToast(prev, nextToast, focusedId));

			return id;
		},
		[language],
	);

	const controller = useMemo<ToastController>(
		() => ({
			showToast,
			info: (message, options) => showToast({ ...options, message, variant: "info" }),
			success: (message, options) => showToast({ ...options, message, variant: "success" }),
			error: (message, options) => showToast({ ...options, message, variant: "error" }),
			dismissToast,
		}),
		[showToast, dismissToast],
	);

	return (
		<ToastContext.Provider value={controller}>
			{children}
			<section
				onPointerLeave={revealPending}
				onBlur={(event) => {
					if (!event.currentTarget.contains(event.relatedTarget)) revealPending();
				}}
				data-print-hide
				aria-label={t("common.notifications")}
				aria-live="polite"
				aria-atomic="false"
				className={cx(
					"fixed inset-x-4 bottom-20 z-50 flex flex-col gap-2.5 mb-safe",
					"md:inset-x-auto md:bottom-6 md:right-6 md:w-96",
					"max-h-[calc(100dvh-7rem)] overflow-y-auto",
				)}
			>
				{displayedToasts(toasts).map((item) => (
					<Toast
						key={item.key}
						onArrival={onArrival}
						onSeen={item.seen ? undefined : () => markSeen(item.key)}
						lang={item.lang}
						count={item.count}
						id={item.id}
						message={item.message}
						variant={item.variant}
						action={item.action}
						durationMs={item.durationMs}
						onDismiss={dismissToast}
					/>
				))}
			</section>
		</ToastContext.Provider>
	);
}

export function useToast(): ToastController {
	const ctx = useContext(ToastContext);
	if (ctx === null) {
		throw new Error("useToast must be used within a ToastProvider");
	}
	return ctx;
}

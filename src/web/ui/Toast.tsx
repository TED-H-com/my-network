import { AlertCircle, CheckCircle2, Info, X } from "lucide-react";
import {
	createContext,
	type ReactNode,
	useCallback,
	useContext,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { useT } from "../i18n/index.tsx";
import { cx } from "./helpers.tsx";

export type ToastVariant = "info" | "success" | "error";

export interface ToastAction {
	readonly label: string;
	readonly onClick: () => void;
}

export interface ToastInput {
	readonly id?: string | undefined;
	readonly message: ReactNode;
	readonly variant?: ToastVariant | undefined;
	readonly durationMs?: number | undefined;
	readonly action?: ToastAction | undefined;
}

export interface ToastProps {
	readonly id: string;
	readonly message: ReactNode;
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

export function Toast({ id, message, variant = "info", action, onDismiss }: ToastProps) {
	const t = useT();
	const style = VARIANT_STYLES[variant];
	const Icon = variant === "success" ? CheckCircle2 : variant === "error" ? AlertCircle : Info;

	return (
		<div
			role={variant === "error" ? "alert" : "status"}
			className={cx(
				"pointer-events-auto flex w-full items-center gap-3 rounded-[var(--radius-card)]",
				"border bg-surface px-4 py-3 text-sm text-ink-primary shadow-[var(--shadow-overlay)]",
				style.border,
			)}
		>
			<Icon aria-hidden="true" className={cx("size-5 shrink-0", style.iconColor)} />
			<div className="min-w-0 flex-1 leading-snug">{message}</div>
			{action !== undefined && (
				<button
					type="button"
					onClick={() => {
						action.onClick();
						onDismiss(id);
					}}
					className={cx(
						"inline-flex min-h-9 shrink-0 items-center rounded-lg bg-surface-tint px-3 py-1.5",
						"text-xs font-semibold text-brand-700 hover:bg-brand-100 transition-colors cursor-pointer",
					)}
				>
					{action.label}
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
	readonly id: string;
	readonly message: ReactNode;
	readonly variant: ToastVariant;
	readonly durationMs: number;
	readonly action?: ToastAction | undefined;
}

export interface ToastController {
	readonly showToast: (input: ToastInput) => string;
	readonly info: (message: ReactNode, options?: Omit<ToastInput, "message" | "variant">) => string;
	readonly success: (
		message: ReactNode,
		options?: Omit<ToastInput, "message" | "variant">,
	) => string;
	readonly error: (message: ReactNode, options?: Omit<ToastInput, "message" | "variant">) => string;
	readonly dismissToast: (id: string) => void;
}

const ToastContext = createContext<ToastController | null>(null);

export interface ToastProviderProps {
	readonly children: ReactNode;
}

export function ToastProvider({ children }: ToastProviderProps) {
	const t = useT();
	const [toasts, setToasts] = useState<readonly StoredToast[]>([]);
	const counterRef = useRef(0);
	const timersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

	const dismissToast = useCallback((id: string) => {
		const timer = timersRef.current.get(id);
		if (timer !== undefined) {
			clearTimeout(timer);
			timersRef.current.delete(id);
		}
		setToasts((prev) => prev.filter((item) => item.id !== id));
	}, []);

	const showToast = useCallback((input: ToastInput): string => {
		counterRef.current += 1;
		const id = input.id ?? `toast-${counterRef.current}`;
		const variant = input.variant ?? "info";
		const durationMs = input.durationMs ?? 4500;

		const existingTimer = timersRef.current.get(id);
		if (existingTimer !== undefined) {
			clearTimeout(existingTimer);
			timersRef.current.delete(id);
		}

		const nextToast: StoredToast = {
			id,
			message: input.message,
			variant,
			durationMs,
			action: input.action,
		};

		setToasts((prev) => {
			const filtered = prev.filter((item) => item.id !== id);
			return [...filtered.slice(-4), nextToast];
		});

		if (durationMs > 0) {
			const timer = setTimeout(() => {
				timersRef.current.delete(id);
				setToasts((prev) => prev.filter((item) => item.id !== id));
			}, durationMs);
			timersRef.current.set(id, timer);
		}

		return id;
	}, []);

	useEffect(() => {
		const timers = timersRef.current;
		return () => {
			for (const timer of timers.values()) {
				clearTimeout(timer);
			}
			timers.clear();
		};
	}, []);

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
				data-print-hide
				aria-label={t("common.notifications")}
				aria-live="polite"
				aria-atomic="false"
				className={cx(
					"pointer-events-none fixed inset-x-4 bottom-20 z-50 flex flex-col gap-2.5 mb-safe",
					"md:inset-x-auto md:bottom-6 md:right-6 md:w-96",
				)}
			>
				{toasts.map((item) => (
					<Toast
						key={item.id}
						id={item.id}
						message={item.message}
						variant={item.variant}
						action={item.action}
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

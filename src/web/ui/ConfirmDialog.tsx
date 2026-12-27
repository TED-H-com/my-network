import {
	createContext,
	type ReactNode,
	useCallback,
	useContext,
	useEffect,
	useRef,
	useState,
} from "react";
import { useT } from "../i18n/index.tsx";
import { Button } from "./Button.tsx";
import { Dialog } from "./Dialog.tsx";

export type ConfirmTone = "primary" | "danger";

export interface ConfirmOptions {
	readonly title: ReactNode;
	readonly description?: ReactNode | undefined;
	readonly confirmLabel?: string | undefined;
	readonly cancelLabel?: string | undefined;
	readonly tone?: ConfirmTone | undefined;
}

export interface ConfirmDialogProps extends ConfirmOptions {
	readonly open: boolean;
	readonly loading?: boolean | undefined;
	readonly onConfirm: () => void;
	readonly onCancel: () => void;
}

export function ConfirmDialog({
	open,
	title,
	description,
	confirmLabel,
	cancelLabel,
	tone = "primary",
	loading = false,
	onConfirm,
	onCancel,
}: ConfirmDialogProps) {
	const t = useT();

	return (
		<Dialog
			open={open}
			onClose={onCancel}
			title={title}
			description={description}
			size="sm"
			dismissible={!loading}
			footer={
				<>
					<Button variant="secondary" disabled={loading} onClick={onCancel}>
						{cancelLabel ?? t("common.cancel")}
					</Button>
					<Button
						variant={tone === "danger" ? "danger" : "primary"}
						loading={loading}
						onClick={onConfirm}
					>
						{confirmLabel ?? t("common.confirm")}
					</Button>
				</>
			}
		/>
	);
}

interface PendingConfirmRequest {
	readonly options: ConfirmOptions;
	readonly resolve: (confirmed: boolean) => void;
}

type ConfirmFn = (options: ConfirmOptions) => Promise<boolean>;

const ConfirmContext = createContext<ConfirmFn | null>(null);

export interface ConfirmProviderProps {
	readonly children: ReactNode;
}

export function ConfirmProvider({ children }: ConfirmProviderProps) {
	const [active, setActive] = useState<PendingConfirmRequest | null>(null);
	const queueRef = useRef<PendingConfirmRequest[]>([]);
	const activeRef = useRef<PendingConfirmRequest | null>(null);
	activeRef.current = active;

	const advanceQueue = useCallback(() => {
		const next = queueRef.current.shift() ?? null;
		setActive(next);
	}, []);

	const settle = useCallback(
		(confirmed: boolean) => {
			const current = activeRef.current;
			if (current !== null) {
				current.resolve(confirmed);
			}
			advanceQueue();
		},
		[advanceQueue],
	);

	useEffect(() => {
		return () => {
			// Activity keeps state on hide. Cancel the prompt along with its promise
			// so a destructive action always needs a fresh decision after sign-in.
			if (activeRef.current !== null) {
				activeRef.current.resolve(false);
				activeRef.current = null;
				setActive(null);
			}
			for (const queued of queueRef.current) {
				queued.resolve(false);
			}
			queueRef.current = [];
		};
	}, []);

	const confirm = useCallback<ConfirmFn>((options) => {
		return new Promise<boolean>((resolve) => {
			const request: PendingConfirmRequest = { options, resolve };
			if (activeRef.current === null) {
				setActive(request);
			} else {
				queueRef.current.push(request);
			}
		});
	}, []);

	return (
		<ConfirmContext.Provider value={confirm}>
			{children}
			{active !== null && (
				<ConfirmDialog
					open
					title={active.options.title}
					description={active.options.description}
					confirmLabel={active.options.confirmLabel}
					cancelLabel={active.options.cancelLabel}
					tone={active.options.tone}
					onConfirm={() => settle(true)}
					onCancel={() => settle(false)}
				/>
			)}
		</ConfirmContext.Provider>
	);
}

export function useConfirm(): ConfirmFn {
	const ctx = useContext(ConfirmContext);
	if (ctx === null) {
		throw new Error("useConfirm must be used within a ConfirmProvider");
	}
	return ctx;
}

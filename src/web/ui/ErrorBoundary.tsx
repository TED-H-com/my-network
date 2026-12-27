import { AlertTriangle, RefreshCw, RotateCcw } from "lucide-react";
import { Component, type ReactNode } from "react";
import { errorText } from "../data/errors.ts";
import { useT } from "../i18n/index.tsx";
import { Button } from "./Button.tsx";
import { Card } from "./Card.tsx";

export class ModuleLoadError extends Error {}

export interface ErrorBoundaryFallbackProps {
	readonly error: Error;
	readonly reset: () => void;
}

export interface ErrorBoundaryProps {
	readonly fallback?: ReactNode | ((props: ErrorBoundaryFallbackProps) => ReactNode) | undefined;
	/** A new value clears a shown error. Healthy children are not remounted. */
	readonly resetKey?: string | undefined;
	readonly children: ReactNode;
}

interface ErrorBoundaryState {
	readonly error: Error | null;
	readonly resetKey?: string | undefined;
}

function DefaultErrorBoundaryFallback({ error, reset }: ErrorBoundaryFallbackProps) {
	const t = useT();

	return (
		<div className="mx-auto flex min-h-[60dvh] max-w-lg items-center justify-center p-6">
			<Card padding="lg" className="w-full text-center">
				<div className="mx-auto mb-4 inline-flex size-12 items-center justify-center rounded-full bg-danger-50 text-danger-700">
					<AlertTriangle aria-hidden="true" className="size-6" />
				</div>
				<h2 className="m-0 text-lg font-semibold text-ink-primary">{t("common.boundaryTitle")}</h2>
				<p className="m-0 mt-2 text-sm leading-relaxed text-ink-secondary">
					{t("common.boundaryDescription")}
				</p>
				{error.message !== "" && (
					<p className="m-0 mt-3 rounded-lg bg-surface-subtle px-3 py-2 font-mono text-xs text-ink-secondary break-words">
						{errorText(t, error)}
					</p>
				)}
				<div className="mt-6 flex flex-wrap items-center justify-center gap-3">
					<Button variant="secondary" leadingIcon={RotateCcw} onClick={reset}>
						{t("common.resetView")}
					</Button>
					<Button
						variant="primary"
						leadingIcon={RefreshCw}
						onClick={() => {
							if (typeof window !== "undefined") window.location.reload();
						}}
					>
						{t("common.reloadPage")}
					</Button>
				</div>
			</Card>
		</div>
	);
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
	override state: ErrorBoundaryState = { error: null };

	static getDerivedStateFromProps(
		props: ErrorBoundaryProps,
		state: ErrorBoundaryState,
	): Partial<ErrorBoundaryState> | null {
		return props.resetKey === state.resetKey ? null : { error: null, resetKey: props.resetKey };
	}

	static getDerivedStateFromError(thrown: unknown): Partial<ErrorBoundaryState> {
		const error = thrown instanceof Error ? thrown : new Error(String(thrown));
		return { error };
	}

	readonly reset = (): void => {
		// Both React.lazy and the browser module map can remember a failed import.
		// Only that failure needs a fresh document at the current route.
		if (this.state.error instanceof ModuleLoadError) {
			window.location.reload();
			return;
		}
		this.setState({ error: null });
	};

	override render(): ReactNode {
		const { error } = this.state;
		if (error === null) return this.props.children;

		const { fallback } = this.props;
		if (typeof fallback === "function") {
			return fallback({ error, reset: this.reset });
		}
		if (fallback !== undefined) {
			return fallback;
		}
		return <DefaultErrorBoundaryFallback error={error} reset={this.reset} />;
	}
}

import { useSyncExternalStore } from "react";
import { errorText } from "../data/errors.ts";
import { useT } from "../i18n/index.tsx";
import { ErrorState } from "../ui/index.ts";

function subscribe(listener: () => void) {
	window.addEventListener("online", listener);
	window.addEventListener("offline", listener);
	return () => {
		window.removeEventListener("online", listener);
		window.removeEventListener("offline", listener);
	};
}
export function useOnline() {
	return useSyncExternalStore(subscribe, () => navigator.onLine);
}
export function QueryError({
	query,
}: {
	query: { error: Error | null; refetch: () => Promise<unknown> };
}) {
	const t = useT();
	const online = useOnline();
	return query.error ? (
		<ErrorState
			compact
			description={errorText(t, query.error)}
			onRetry={online ? () => void query.refetch() : undefined}
		/>
	) : null;
}

import { useEffect, useState } from "react";
import type { Preferences } from "../../shared/api.ts";
import type { ContactKind } from "../../shared/vocab.ts";

type Format = typeof import("./phone-format.ts").displayNumber;

/**
 * How a contact value is shown. The formatter and its numbering data are fetched only once local
 * display is on. Until they arrive, or when they cannot be fetched, numbers stay as printed.
 */
export function useNumberDisplay(preferences: Preferences | undefined) {
	const [format, setFormat] = useState<Format>();
	const on = preferences?.showLocalNumbers === true;
	useEffect(() => {
		if (on)
			import("./phone-format.ts").then(
				(loaded) => setFormat(() => loaded.displayNumber),
				() => {},
			);
	}, [on]);
	return (kind: ContactKind, value: string) => (format ? format(kind, value, preferences) : value);
}

import { useQueryClient } from "@tanstack/react-query";
import { useLayoutEffect } from "react";
import type { LineView } from "../../../shared/line.ts";
import { queryKeys } from "../../data/keys.ts";
import { useSubmission } from "../../data/submission.ts";
import { useT } from "../../i18n/index.tsx";
import { useResultHeading } from "./common.tsx";
import type { Drop } from "./lineForm.ts";

export const lineActionKey = ["line-action"] as const;
export const blockStyle = "grid min-w-0 grid-cols-1 gap-3 border-t border-hairline pt-4";
export const headingStyle = "font-semibold text-ink-primary scroll-mt-20";

// Chromium can blur a newly disabled button after layout. Hand focus off before
// that happens, including when the server takes a long time to answer.
export function useLineHeading(pending: boolean, result: string | boolean = "") {
	const heading = useResultHeading(`${pending}:${result}`);
	useLayoutEffect(() => {
		if (pending && document.activeElement?.matches(":disabled"))
			heading.current?.focus({ preventScroll: true });
	}, [pending, heading]);
	return heading;
}

export function useLineAction<Result, Input = void>(mutationFn: (input: Input) => Promise<Result>) {
	const client = useQueryClient();
	return useSubmission({
		mutationKey: lineActionKey,
		mutationFn,
		gcTime: 0,
		// A lost reply or a failed cleanup can still leave changes on the server.
		onSettled: () => client.invalidateQueries({ queryKey: queryKeys.settings }),
	});
}

export function UrlReason({ reason }: { reason: LineView["urlReason"] }) {
	const t = useT();
	return <p>{t(reason === "https_required" ? "errors.lineMenuHttps" : "line.public_url_unset")}</p>;
}

export function DropList({ items, menu }: { items: readonly Drop[]; menu: boolean }) {
	const t = useT();
	return (
		<>
			{items.map((item) => (
				<span className="block" key={item}>
					• {t(`line.drops.${item}`)}
				</span>
			))}
			{menu && <span className="mt-2 block">{t("line.leaveMenu")}</span>}
		</>
	);
}

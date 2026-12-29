import { useQuery } from "@tanstack/react-query";
import { liffPendingSchema } from "../../shared/line.ts";
import { jsonBody, request, requestNoContent } from "../data/client.ts";
import { errorText } from "../data/errors.ts";
import { useSubmission } from "../data/submission.ts";
import { useT } from "../i18n/index.tsx";
import { Button, Dialog } from "../ui/index.ts";

const linkTimeoutMs = 10_000;

export function LiffLinkDialog({ onClose }: { readonly onClose: () => void }) {
	const t = useT();
	const pending = useQuery({
		queryKey: ["liff-pending"],
		queryFn: () => request("/api/settings/line/liff-pending", liffPendingSchema),
		staleTime: Infinity,
	});
	const link = useSubmission({
		networkMode: "always",
		mutationFn: (tag: string) =>
			requestNoContent("/api/settings/line/liff-link", {
				...jsonBody("POST", { tag }),
				signal: AbortSignal.timeout(linkTimeoutMs),
			}),
		onSuccess: onClose,
	});
	const entry = pending.data?.pending ? pending.data : null;
	const error = link.error ?? pending.error;
	if (!entry && !error) return null;
	return (
		<Dialog
			open
			size="sm"
			title={t("auth.linkLineTitle")}
			description={
				<>
					{entry?.name && <bdi className="mb-3 block font-semibold">{entry.name}</bdi>}
					{t("auth.linkLineHelp")}
				</>
			}
			onClose={onClose}
			dismissible={!link.isPending}
			footer={
				<>
					<Button variant="secondary" disabled={link.isPending} onClick={onClose}>
						{t("auth.notNow")}
					</Button>
					{entry && (
						<Button loading={link.isPending} onClick={() => link.mutate(entry.tag)}>
							{t("auth.linkLine")}
						</Button>
					)}
				</>
			}
		>
			{error && <p role="alert">{errorText(t, error)}</p>}
		</Dialog>
	);
}

import { useQuery } from "@tanstack/react-query";
import { errorText } from "../data/errors.ts";
import { lineApi } from "../data/line.ts";
import { useSubmission } from "../data/submission.ts";
import { useT } from "../i18n/index.tsx";
import { Button, Dialog } from "../ui/index.ts";

const linkTimeoutMs = 10_000;

export type PendingIdentity = Extract<
	Awaited<ReturnType<typeof lineApi.pending>>,
	{ pending: true }
>;

// The question for one identity. Without an identity there is only the reason it could not be read.
export function LinkLineDialog({
	entry,
	problem = null,
	disabled,
	onClose,
}: {
	readonly entry: PendingIdentity | null;
	readonly problem?: Error | null;
	readonly disabled?: boolean;
	readonly onClose: () => void;
}) {
	const t = useT();
	const link = useSubmission({
		networkMode: "always",
		mutationFn: (tag: string) => lineApi.linkLogin(tag, AbortSignal.timeout(linkTimeoutMs)),
		onSuccess: onClose,
	});
	const error = link.error ?? problem;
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
						<Button
							disabled={disabled}
							loading={link.isPending}
							onClick={() => link.mutate(entry.tag)}
						>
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

// After a sign-in that came from LINE: the identity this browser holds, if it still does.
export function LiffLinkDialog({ onClose }: { readonly onClose: () => void }) {
	const pending = useQuery({
		queryKey: ["liff-pending"],
		queryFn: lineApi.pending,
		staleTime: Infinity,
	});
	const entry = pending.data?.pending ? pending.data : null;
	if (!entry && !pending.error) return null;
	return <LinkLineDialog entry={entry} problem={pending.error} onClose={onClose} />;
}

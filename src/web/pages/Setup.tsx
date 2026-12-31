import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { type SessionState, setupRequestSchema } from "../../shared/api.ts";
import { queryKeys } from "../data/keys.ts";
import { sessionApi } from "../data/session.ts";
import { useSubmission } from "../data/submission.ts";
import { useT } from "../i18n/index.tsx";
import { TextField } from "../ui/index.ts";
import { LimitButton } from "../ui/textLimits.tsx";
import { signInError } from "./Login.tsx";
import { SignInForm, SignInLayout } from "./SignInLayout.tsx";

/** What is wrong with the chosen passphrase, before anything is sent. Null when it is fine. */
export function passphraseProblem(
	passphrase: string,
	again: string,
	minLength: number,
): "too_short" | "mismatch" | null {
	if ([...passphrase].length < minLength) return "too_short";
	if (passphrase !== again) return "mismatch";
	return null;
}

export function Setup() {
	const t = useT();
	const client = useQueryClient();
	const session = useQuery({ queryKey: queryKeys.session, queryFn: () => sessionApi.get() });
	const minLength = session.data?.passphraseMinLength ?? 1;
	const [code, setCode] = useState("");
	const [passphrase, setPassphrase] = useState("");
	const [again, setAgain] = useState("");
	const [checked, setChecked] = useState(false);
	const problem = passphraseProblem(passphrase, again, minLength);
	const setup = useSubmission({
		mutationFn: () => sessionApi.setup({ code: code.trim(), passphrase }),
		onSuccess: (state: SessionState) => {
			setPassphrase("");
			setAgain("");
			client.setQueryData(queryKeys.session, state);
		},
	});

	const submit = () => {
		setChecked(true);
		if (code.trim() === "" || problem !== null) return;
		setup.mutate();
	};

	if (session.data?.loginMethod === "supabase") {
		return (
			<SignInLayout title={t("auth.setupTitle")}>
				<p className="text-sm text-ink-secondary">{t("auth.setupNotNeeded")}</p>
			</SignInLayout>
		);
	}

	return (
		<SignInLayout title={t("auth.setupTitle")}>
			<p className="text-sm text-ink-secondary">{t("auth.setupIntro")}</p>
			<SignInForm onSubmit={submit}>
				<TextField
					disabled={setup.isPending}
					label={t("auth.setupCode")}
					hint={t("auth.setupWhereIsCode")}
					placeholder={t("auth.setupCodePlaceholder")}
					autoComplete="one-time-code"
					autoCapitalize="characters"
					spellCheck={false}
					required
					autoFocus
					maxLength={setupRequestSchema.shape.code.maxLength ?? undefined}
					trimForLimit
					value={code}
					onValueChange={setCode}
					actionError={setup.error}
					error={setup.isError ? signInError(t, setup.error, false) : undefined}
				/>
				<TextField
					disabled={setup.isPending}
					label={t("auth.newPassphrase")}
					hint={t("auth.newPassphraseHint", { min: minLength })}
					type="password"
					autoComplete="new-password"
					required
					maxLength={setupRequestSchema.shape.passphrase.maxLength ?? undefined}
					value={passphrase}
					onValueChange={setPassphrase}
					error={
						checked && problem === "too_short"
							? t("auth.passphraseTooShort", { min: minLength })
							: undefined
					}
				/>
				<TextField
					disabled={setup.isPending}
					label={t("auth.confirmPassphrase")}
					type="password"
					autoComplete="new-password"
					required
					maxLength={setupRequestSchema.shape.passphrase.maxLength ?? undefined}
					value={again}
					onValueChange={setAgain}
					error={checked && problem === "mismatch" ? t("auth.passphraseMismatch") : undefined}
				/>
				<LimitButton type="submit" variant="primary" fullWidth loading={setup.isPending}>
					{setup.isPending ? t("auth.finishingSetup") : t("auth.finishSetup")}
				</LimitButton>
			</SignInForm>
		</SignInLayout>
	);
}

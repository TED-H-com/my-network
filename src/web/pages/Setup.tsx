import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Eye, EyeOff } from "lucide-react";
import { useState } from "react";
import { type SessionState, setupRequestSchema } from "../../shared/api.ts";
import { useSetupLink } from "../app/setupLink.ts";
import { ApiError } from "../data/client.ts";
import { queryKeys } from "../data/keys.ts";
import { sessionApi } from "../data/session.ts";
import { useSubmission } from "../data/submission.ts";
import { useT } from "../i18n/index.tsx";
import { IconButton, TextField } from "../ui/index.ts";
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
	const [visible, setVisible] = useState(false);
	const [linked, setLinked] = useSetupLink();
	const [checked, setChecked] = useState(false);
	const tooShort = [...passphrase].length < minLength;
	const setup = useSubmission({
		mutationFn: () => sessionApi.setup({ code: linked ?? code.trim(), passphrase }),
		onError: (error) => {
			if (linked && error instanceof ApiError && error.reason === "invalid_setup_code") {
				setLinked(null);
				setCode("");
			}
		},
		onSuccess: (state: SessionState) => {
			setPassphrase("");
			setLinked(null);
			setCode("");
			client.setQueryData(queryKeys.session, state);
		},
	});

	const submit = () => {
		setChecked(true);
		if ((!linked && !code.trim()) || tooShort) return;
		setVisible(false);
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
			<p className="text-sm text-ink-secondary">
				{t(linked ? "auth.setupLinked" : "auth.setupIntro")}
			</p>
			<SignInForm onSubmit={submit}>
				{!linked && (
					<TextField
						disabled={setup.isPending}
						label={t("auth.setupCode")}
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
						error={
							setup.isError
								? signInError(t, setup.error, false)
								: checked && !code.trim()
									? t("auth.enterCode")
									: undefined
						}
					/>
				)}
				<TextField
					disabled={setup.isPending}
					label={t("auth.newPassphrase")}
					hint={t("auth.setupLength", { min: minLength })}
					type={visible ? "text" : "password"}
					autoCapitalize="none"
					autoCorrect="off"
					spellCheck={false}
					autoComplete="new-password"
					required
					autoFocus={!!linked}
					maxLength={setupRequestSchema.shape.passphrase.maxLength ?? undefined}
					value={passphrase}
					onValueChange={setPassphrase}
					trailing={
						<IconButton
							icon={visible ? EyeOff : Eye}
							label={t(visible ? "auth.hidePassword" : "auth.showPassword")}
							disabled={setup.isPending}
							onClick={() => setVisible(!visible)}
						/>
					}
					actionError={linked ? setup.error : null}
					error={
						checked && tooShort
							? t("auth.passphraseTooShort", { min: minLength })
							: linked && setup.isError
								? signInError(t, setup.error, false)
								: undefined
					}
				/>
				<LimitButton type="submit" variant="primary" fullWidth loading={setup.isPending}>
					{setup.isPending ? t("auth.finishingSetup") : t("auth.finishSetup")}
				</LimitButton>
			</SignInForm>
			{!linked && (
				<details className="text-sm text-ink-secondary">
					<summary className="min-h-11 cursor-pointer py-3 font-medium text-brand-700">
						{t("auth.findCode")}
					</summary>
					<p className="mt-2">{t("auth.setupWhereIsCode")}</p>
				</details>
			)}
		</SignInLayout>
	);
}

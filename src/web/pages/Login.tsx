import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { useSearch } from "wouter/use-browser-location";
import { loginRequestSchema, type SessionState } from "../../shared/api.ts";
import { ApiError } from "../data/client.ts";
import { errorText } from "../data/errors.ts";
import { queryKeys } from "../data/keys.ts";
import { liffNotice, sessionApi } from "../data/session.ts";
import { useSubmission } from "../data/submission.ts";
import { type TranslateFn, useT } from "../i18n/index.tsx";
import { useFocusOnChange } from "../ui/focus.ts";
import { TextField, useLiveRegionReady } from "../ui/index.ts";
import { LimitButton } from "../ui/textLimits.tsx";
import { SignInForm, SignInLayout } from "./SignInLayout.tsx";

/** The words for a refused sign-in or setup, from the server's error code and details. */
export function signInError(t: TranslateFn, error: Error, supabase: boolean): string {
	if (!(error instanceof ApiError)) return t("auth.failed", { message: error.message });
	if (error.code === "rate_limited") {
		const seconds = error.details.retryAfterSeconds;
		return typeof seconds === "number" && seconds > 0
			? t("auth.tooManyAttempts", { minutes: Math.max(1, Math.ceil(seconds / 60)) })
			: t("auth.tooManyAttemptsSoon");
	}
	if (error.reason === "invalid_credentials" || (error.status === 401 && !error.reason)) {
		return supabase ? t("auth.wrongEmailOrPassword") : t("auth.wrongPassphrase");
	}
	return errorText(t, error);
}

export function Login() {
	const t = useT();
	const ready = useLiveRegionReady();
	const notice = liffNotice(useSearch());
	const client = useQueryClient();
	// AuthGate owns the session check. Mounting Login after a 401 must not start a second one.
	const session = useQuery<SessionState>({ queryKey: queryKeys.session, enabled: false });
	const supabase = session.data?.loginMethod === "supabase";
	const [email, setEmail] = useState("");
	const [passphrase, setPassphrase] = useState("");
	const login = useSubmission({
		mutationFn: () =>
			sessionApi.login(supabase ? { email: email.trim(), passphrase } : { passphrase }),
		onSuccess: (state: SessionState) => {
			setPassphrase("");
			client.setQueryData(queryKeys.session, state);
		},
	});

	const password = useRef<HTMLInputElement>(null);
	const failed = login.isError && !login.isPending;
	useFocusOnChange(failed, () => (failed ? password.current : null));

	const submit = () => {
		if (passphrase === "" || (supabase && email.trim() === "")) return;
		login.mutate();
	};

	return (
		<SignInLayout title={t("auth.loginTitle")}>
			<p className="text-sm text-ink-secondary">
				{supabase ? t("auth.loginIntroSupabase") : t("auth.loginIntro")}
			</p>
			{notice && (
				<p role="status" className="text-sm font-medium text-ink-primary">
					{ready && t(`auth.${notice}`)}
				</p>
			)}
			<SignInForm onSubmit={submit}>
				{supabase && (
					<TextField
						disabled={login.isPending}
						label={t("auth.email")}
						type="email"
						autoComplete="username"
						required
						maxLength={loginRequestSchema.shape.email.unwrap().maxLength ?? undefined}
						trimForLimit
						value={email}
						onValueChange={setEmail}
					/>
				)}
				<TextField
					ref={password}
					disabled={login.isPending}
					label={supabase ? t("auth.password") : t("auth.passphrase")}
					type="password"
					autoComplete="current-password"
					required
					autoFocus
					maxLength={loginRequestSchema.shape.passphrase.maxLength ?? undefined}
					value={passphrase}
					onValueChange={setPassphrase}
					error={login.isError ? signInError(t, login.error, supabase) : undefined}
				/>
				<LimitButton
					type="submit"
					variant="primary"
					fullWidth
					loading={login.isPending}
					disabled={passphrase === "" || (supabase && email.trim() === "")}
				>
					{login.isPending ? t("auth.signingIn") : t("auth.signIn")}
				</LimitButton>
			</SignInForm>
		</SignInLayout>
	);
}

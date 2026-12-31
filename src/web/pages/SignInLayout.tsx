import type { ReactNode } from "react";
import type { UiLanguage } from "../../shared/vocab.ts";
import { BrandMark } from "../app/BrandMark.tsx";
import { languageOptions, useLanguage, useT } from "../i18n/index.tsx";
import { Card, SegmentedControl } from "../ui/index.ts";
import { TextLimitScope, useOverLimitField } from "../ui/textLimits.tsx";

/** Direct form submissions skip the button click, and noValidate skips native validity checks. */
export function SignInForm({ children, onSubmit }: { children: ReactNode; onSubmit: () => void }) {
	const overLimit = useOverLimitField();
	return (
		<form
			className="flex flex-col gap-4"
			noValidate
			onSubmit={(event) => {
				event.preventDefault();
				if (overLimit) overLimit.focus();
				else onSubmit();
			}}
		>
			{children}
		</form>
	);
}

/** The frame of the sign-in and setup screens: the mark, the name, a language switch, one card. */
export function SignInLayout({
	title,
	children,
}: {
	readonly title: string;
	readonly children: ReactNode;
}) {
	const t = useT();
	const { language, setLanguage } = useLanguage();
	return (
		<main className="flex min-h-dvh flex-col items-center justify-center bg-surface-subtle px-4 py-10">
			<div className="flex w-full max-w-md flex-col gap-6">
				<div className="flex items-center justify-between gap-3">
					<div className="flex min-w-0 items-center gap-3">
						<BrandMark className="size-10" />
						<div className="min-w-0">
							<p className="text-base font-semibold text-ink-primary wrap-anywhere">
								{t("app.name")}
							</p>
							<p className="text-xs text-ink-secondary wrap-anywhere">
								{language === "zh-TW" ? t("app.englishName") : "我的人脈"}
							</p>
						</div>
					</div>
					<SegmentedControl<UiLanguage>
						ariaLabel={t("nav.language")}
						value={language}
						onChange={setLanguage}
						options={languageOptions(t, true)}
					/>
				</div>
				<Card padding="lg" className="flex flex-col gap-5">
					<h1 tabIndex={-1} className="text-xl font-semibold text-ink-primary">
						{title}
					</h1>
					<TextLimitScope>{children}</TextLimitScope>
				</Card>
				<p className="text-center text-xs text-ink-tertiary">{t("auth.tagline")}</p>
			</div>
		</main>
	);
}

import type { ReactNode } from "react";
import type { UiLanguage } from "../../shared/vocab.ts";
import { BrandMark } from "../app/BrandMark.tsx";
import { useLanguage, useT } from "../i18n/index.tsx";
import { Card, SegmentedControl } from "../ui/index.ts";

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
							<p className="truncate text-base font-semibold text-ink-primary">{t("app.name")}</p>
							<p className="truncate text-xs text-ink-secondary">
								{language === "zh-TW" ? t("app.englishName") : "我的人脈"}
							</p>
						</div>
					</div>
					<SegmentedControl<UiLanguage>
						ariaLabel={t("nav.language")}
						value={language}
						onChange={setLanguage}
						options={[
							{ value: "zh-TW", label: t("nav.langShortZh") },
							{ value: "en", label: t("nav.langShortEn") },
						]}
					/>
				</div>
				<Card padding="lg" className="flex flex-col gap-5">
					<h1 tabIndex={-1} className="text-xl font-semibold text-ink-primary">
						{title}
					</h1>
					{children}
				</Card>
				<p className="text-center text-xs text-ink-tertiary">{t("auth.tagline")}</p>
			</div>
		</main>
	);
}

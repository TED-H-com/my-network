import { useState } from "react";
import type { LineView, RichMenuInput } from "../../../shared/line.ts";
import type { UiLanguage } from "../../../shared/vocab.ts";
import { ApiError } from "../../data/client.ts";
import { lineApi } from "../../data/line.ts";
import { timestamp, toHtmlLang, useLanguage, useT } from "../../i18n/index.tsx";
import { Button, SegmentedControl, useConfirm } from "../../ui/index.ts";
import { sharedFailure } from "../../ui/recoveryFocus.tsx";
import { Facts, Failure } from "./common.tsx";
import { blockStyle, headingStyle, useLineAction, useLineHeading } from "./lineActions.tsx";

type Target = NonNullable<RichMenuInput["target"]>;
export function LineMenu({ view, language }: { view: LineView; language: UiLanguage }) {
	const t = useT();
	const ui = useLanguage();
	const confirm = useConfirm();
	const { richMenuId, unfinishedMenuId, richMenuTarget, richMenuLanguage, richMenuCreatedAt } =
		view;
	const recorded = richMenuId || unfinishedMenuId;
	const [choice, choose] = useState<Target>();
	const target = choice ?? richMenuTarget ?? "browser";
	const create = useLineAction(async (input: RichMenuInput) => {
		try {
			return await lineApi.create(input);
		} catch (error) {
			if (!(error instanceof ApiError && error.reason === "line_menu_replace")) throw error;
			if (await confirm({ title: t("errors.lineMenuReplace"), tone: "danger" }))
				return lineApi.create({ ...input, replace: true });
			return undefined;
		}
	});
	const check = useLineAction(lineApi.checkMenu);
	const remove = useLineAction(lineApi.remove);
	const pending = create.isPending || check.isPending || remove.isPending;
	const heading = useLineHeading(pending);
	const failure = sharedFailure([create, check, remove]);
	const { error } = failure;
	const failed = error instanceof ApiError && error.details.unfinishedMenuId;
	const cleanup = create.data?.cleanupFailedId;
	function reset() {
		create.reset();
		check.reset();
		remove.reset();
	}
	return (
		<div className={blockStyle}>
			<h3 ref={heading} tabIndex={-1} className={headingStyle}>
				{t("line.menu")}
			</h3>
			<p>{t("line.personal")}</p>
			{richMenuId && (
				<Facts
					rows={[
						[t("line.menuId"), richMenuId],
						[t("line.target"), t(richMenuTarget === "liff" ? "line.inside" : "line.browser")],
						[
							t("line.language"),
							richMenuLanguage && (
								<span key="lang" lang={toHtmlLang(richMenuLanguage)}>
									{t(richMenuLanguage === "en" ? "nav.langEn" : "nav.langZhTw")}
								</span>
							),
						],
						[t("line.created"), richMenuCreatedAt && timestamp(richMenuCreatedAt, ui.language)],
					]}
				/>
			)}
			{unfinishedMenuId && <p role="status">{t("line.unfinished", { id: unfinishedMenuId })}</p>}
			{richMenuLanguage && richMenuLanguage !== language && <p>{t("line.languageHint")}</p>}
			<p>{t("line.targetHelp")}</p>
			<SegmentedControl
				fullWidth
				ariaLabel={t("line.target")}
				options={[
					{ value: "browser", label: t("line.browser") },
					{ value: "liff", label: t("line.inside") },
				]}
				value={target}
				onChange={choose}
			/>
			<div className="flex flex-wrap gap-2">
				<Button
					loading={create.isPending}
					onClick={() => {
						reset();
						create.mutate(
							{ target },
							{
								onSuccess: (result) => {
									if (result) choose(undefined);
								},
							},
						);
					}}
				>
					{t(richMenuId ? "line.again" : "line.create")}
				</Button>
				<Button
					variant="secondary"
					loading={check.isPending}
					onClick={() => {
						reset();
						check.mutate();
					}}
				>
					{t("line.check")}
				</Button>
				{recorded && (
					<Button
						variant="danger"
						loading={remove.isPending}
						onClick={async () => {
							if (!(await confirm({ title: t("line.removeQuestion"), tone: "danger" }))) return;
							reset();
							remove.mutate();
						}}
					>
						{t("line.remove")}
					</Button>
				)}
			</div>
			<div aria-live="polite">
				{cleanup && <p>{t("line.cleanup", { id: cleanup })}</p>}
				{check.data && (
					<p>
						{t(
							!check.data.exists
								? "line.missing"
								: check.data.linked
									? "line.existsLinked"
									: "line.existsOther",
						)}
					</p>
				)}
				<Failure {...failure} />
				{typeof failed === "string" && <p>{t("line.failedId", { id: failed })}</p>}
			</div>
		</div>
	);
}

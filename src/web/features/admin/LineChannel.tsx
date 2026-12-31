import { type LineView, linePutSchema, lineViewSchema } from "../../../shared/line.ts";
import { lineApi } from "../../data/line.ts";
import { useT } from "../../i18n/index.tsx";
import { Button, Switch, TextField, useConfirm } from "../../ui/index.ts";
import { TextLimitScope } from "../../ui/textLimits.tsx";
import { Failure } from "./common.tsx";
import { DropList, headingStyle, useLineAction, useLineHeading } from "./lineActions.tsx";
import { lineDraft, lineDrops, lineEdit, lineInput } from "./lineForm.ts";
import { SettingButtons, useSettingEditor } from "./SettingEditor.tsx";

export function useLineEditor(view: LineView) {
	return useSettingEditor({
		section: "line",
		snapshot: view,
		fields: lineDraft(view),
		reason: "line_changed",
		schema: lineViewSchema,
		send: lineApi.save,
		refresh: "settings",
	});
}

export function LineChannel({
	view,
	editor,
	credentials,
	connected,
}: {
	view: LineView;
	editor: ReturnType<typeof useLineEditor>;
	credentials: boolean;
	connected: boolean;
}) {
	const t = useT();
	const confirm = useConfirm();
	const check = useLineAction(lineApi.check);
	const { value, hint, dirty } = editor;
	const heading = useLineHeading(editor.isPending || check.isPending, `${connected}:${dirty}`);
	const input = lineInput(view, value);
	const validation = linePutSchema.safeParse(input);
	const invalid = (key: string) =>
		validation.error?.issues.some((issue) => issue.path.at(-1) === key);
	function change(patch: Partial<typeof value>) {
		const edit = lineEdit(value, patch);
		editor.change(edit.patch, edit.pin);
		check.reset();
	}
	async function save() {
		const items = lineDrops(view, value);
		if (
			items.length &&
			!(await confirm({
				title: t("line.saveQuestion"),
				tone: "danger",
				description: <DropList items={items} menu={items.includes("menu")} />,
			}))
		)
			return;
		editor.submit(input);
	}
	function toggle(key: "enabled" | "webhook" | "liff", stored: boolean) {
		return (
			<Switch
				label={t(`line.${key}`)}
				checked={value[key]}
				onCheckedChange={(v) => change({ [key]: v })}
				description={
					<>
						{key === "enabled" && <span className="block">{t("line.off")}</span>}
						{hint(key, t(stored ? "admin.on" : "admin.off"))}
					</>
				}
			/>
		);
	}
	function id(key: "channelId" | "loginChannelId" | "liffId") {
		return (
			<TextField
				label={t(`line.${key}`)}
				maxLength={
					(key === "channelId"
						? linePutSchema.shape.channelId
						: linePutSchema.shape.liff.shape[key]
					).maxLength ?? undefined
				}
				value={value[key]}
				hint={hint(key)}
				autoComplete="off"
				inputMode={key === "liffId" ? "text" : "numeric"}
				error={invalid(key) && t(key === "liffId" ? "line.invalidLiff" : "line.digits")}
				onValueChange={(v) => change({ [key]: v })}
			/>
		);
	}
	return (
		<TextLimitScope>
			<h3 ref={heading} tabIndex={-1} className={headingStyle}>
				{t("line.channel")}
			</h3>
			{editor.notice}
			{toggle("enabled", view.enabled)}
			<div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
				{id("channelId")}
				<TextField
					type="password"
					autoComplete="new-password"
					label={t("line.secret")}
					maxLength={linePutSchema.shape.channelSecret.unwrap().maxLength ?? undefined}
					trimForLimit
					value={value.secret}
					hint={view.hasSecret && t("line.stored")}
					onValueChange={(secret) => change({ secret })}
				/>
			</div>
			{toggle("webhook", view.webhook.enabled)}
			<div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
				{id("loginChannelId")}
				{id("liffId")}
			</div>
			{toggle("liff", view.liff.enabled)}
			<Failure error={editor.error} />
			<div className="flex flex-wrap gap-2">
				<SettingButtons editor={editor} disabled={!validation.success} onSave={save} />
				{dirty && !editor.refused && (
					<Button variant="secondary" onClick={editor.reset}>
						{t("common.cancel")}
					</Button>
				)}
			</div>
			{dirty && <p role="status">{t("line.dirty")}</p>}
			{credentials && (
				<fieldset disabled={dirty} className="grid min-w-0 grid-cols-1 gap-2">
					<p>
						{view.bot ? (
							<>
								{t("line.checked")} · <bdi>{view.bot.displayName}</bdi>{" "}
								<bdi>{view.bot.basicId}</bdi>
							</>
						) : (
							t("line.unchecked")
						)}
					</p>
					<Button
						variant="secondary"
						loading={check.isPending}
						className="sm:justify-self-start"
						onClick={() => check.mutate()}
					>
						{t("line.test")}
					</Button>
					<div aria-live="polite">
						<Failure error={check.error} />
						{check.data && view.bot && <p className="text-success-700">{t("line.connected")}</p>}
					</div>
				</fieldset>
			)}
		</TextLimitScope>
	);
}

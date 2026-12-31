import { useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import type { z } from "zod";
import { queryKeys } from "../../data/keys.ts";
import { researchSettings } from "../../data/research.ts";
import { useT } from "../../i18n/index.tsx";
import { Button } from "../../ui/index.ts";
import { Alert } from "../../ui/recoveryFocus.tsx";
import { Save, useAction } from "./common.tsx";
import { editSettings, reconcileSettings, type SettingsDraft, settingConflict } from "./logic.ts";

export const generalSettingsKey = [...queryKeys.settings, "general"] as const;

export const scheduledSettingsKey = [...queryKeys.settings, "scheduled-backups"] as const;

export function useSettingEditor<
	Fields extends object,
	Base extends object,
	Input,
	Result extends Base,
>({
	section,
	snapshot,
	fields,
	reason,
	schema,
	send,
	refresh,
}: {
	section:
		| "ai"
		| "followupWording"
		| "face"
		| "preferences"
		| "options"
		| "line"
		| "scheduledBackups"
		| "research";
	snapshot: Result;
	fields: Fields;
	reason: string;
	schema: z.ZodType<Base>;
	send: (input: Input) => Promise<Result>;
	refresh: "all" | "settings";
}) {
	const client = useQueryClient();
	const t = useT();
	const [draft, setDraft] = useState<SettingsDraft<Fields>>({});
	const [refused, setRefused] = useState<Fields>();
	const { value, changed } = reconcileSettings(fields, draft, refused);
	const save = useAction(send, refresh, true);
	const queryKey =
		section === "scheduledBackups"
			? scheduledSettingsKey
			: section === "research"
				? researchSettings.queryKey
				: section === "options"
					? queryKeys.googleStatus
					: generalSettingsKey;
	const conflict = (error: Error | null) => settingConflict(error, reason, schema);
	function change(patch: Partial<Fields>, pin?: (keyof Fields)[]) {
		const next = editSettings(draft, fields, patch, pin);
		if (Object.keys(next).length === 0) reset();
		else setDraft(next);
	}
	function reset() {
		setDraft({});
		setRefused(undefined);
		save.reset();
	}
	// Use the reply even if the refresh fails, but never overwrite a newer live section.
	function update(next: Base) {
		client.setQueryData<Record<string, unknown>>(queryKey, (data) =>
			data?.[section] === snapshot ? { ...data, [section]: { ...snapshot, ...next } } : undefined,
		);
	}
	function submit(input: Input, onConflict?: () => void) {
		save.mutate(input, {
			onSuccess: (next) => {
				update(next);
				reset();
			},
			onError: (error) => {
				const stored = conflict(error);
				if (!stored) return;
				setRefused(fields);
				update(stored);
				onConflict?.();
				void client.invalidateQueries({ queryKey });
			},
		});
	}
	function hint(key: keyof Fields, label: ReactNode = String(fields[key])) {
		const [before, after] = t("admin.limitChanged").split("{value}");
		return (
			changed.has(key) && (
				<span role="status" className="text-warning-700">
					{before}
					{label || t("admin.unset")}
					{after}
				</span>
			)
		);
	}
	const conflicted = conflict(save.error);
	const notice = refused && (
		<Alert
			as="p"
			actionError={conflicted ? save.error : null}
			className="rounded-xl bg-warning-50 p-3 text-warning-700"
		>
			{t("admin.settingsChanged")}
		</Alert>
	);
	return {
		value,
		change,
		reset,
		submit,
		hint,
		notice,
		dirty: Object.keys(draft).length > 0,
		refused: !!refused,
		isPending: save.isPending,
		submittedAt: save.submittedAt,
		error: conflicted ? null : save.error,
	};
}

export function SettingButtons({
	editor,
	label,
	disabled,
	onSave,
	onDiscard,
}: {
	editor: { isPending: boolean; refused: boolean; dirty: boolean; reset: () => void };
	label?: string;
	disabled?: boolean;
	onSave: () => void;
	onDiscard?: () => void;
}) {
	const t = useT();
	return (
		<div className="flex flex-wrap gap-2">
			<Save
				pending={editor.isPending}
				disabled={!editor.dirty || !!disabled}
				label={editor.refused ? t("admin.applyMyLimits") : (label ?? t("admin.save"))}
				onClick={onSave}
			/>
			{editor.refused && (
				<Button variant="secondary" disabled={editor.isPending} onClick={onDiscard ?? editor.reset}>
					{t("admin.useSavedLimits")}
				</Button>
			)}
		</div>
	);
}

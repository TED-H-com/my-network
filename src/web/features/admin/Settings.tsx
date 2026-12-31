import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
	CalendarDays,
	ContactRound,
	HardDrive,
	Info,
	KeyRound,
	Languages,
	LogOut,
	MessageCircle,
	Monitor,
	Palette,
	ScanFace,
	ShieldCheck,
	Sparkles,
} from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Link, useSearch } from "wouter";
import {
	type AiSettingsView,
	aiBaseSchema,
	blobUrl,
	type FaceSettings,
	faceSettingsInputSchema,
	followupWordingSchema,
	type Preferences,
	preferencesInputSchema,
	type Settings as SettingsData,
	type UnmatchedFace,
} from "../../../shared/api.ts";
import { joinBilingual } from "../../../shared/bilingual.ts";
import { localDate } from "../../../shared/ids.ts";
import { type ResearchSetting, researchSettingSchema } from "../../../shared/research.ts";
import { AI_PROVIDERS, type AiProvider, type UiLanguage } from "../../../shared/vocab.ts";
import { usePageHeader } from "../../app/PageHeader.tsx";
import { admin } from "../../data/admin.ts";
import { errorText, storedErrorText } from "../../data/errors.ts";
import { queryKeys } from "../../data/keys.ts";
import { resumeEnabled, setResume } from "../../data/place.ts";
import { researchApi, researchSettings } from "../../data/research.ts";
import { formatDate, languageOptions, toHtmlLang, useLanguage, useT } from "../../i18n/index.tsx";
import { hasOpenDialog } from "../../ui/focus.ts";
import {
	Avatar,
	Badge,
	Button,
	Card,
	Checkbox,
	ErrorState,
	ListRow,
	SegmentedControl,
	Select,
	Skeleton,
	Switch,
	TextField,
	useConfirm,
	useToast,
} from "../../ui/index.ts";
import { LimitButton, TextLimitScope } from "../../ui/textLimits.tsx";
import { Calendar, Devices, Passphrase, Tokens } from "./Access.tsx";
import {
	Facts,
	Failure,
	Loaded,
	Panel,
	Save,
	signOutDescription,
	useAction,
	useOnline,
	useStorage,
} from "./common.tsx";
import { FaceCalibrationPanel } from "./FaceCalibration.tsx";
import { Google } from "./Google.tsx";
import { Line } from "./Line.tsx";
import {
	aiBase,
	aiDraft,
	aiEdit,
	aiForm,
	bytes,
	changeProvider,
	modelSuggestions,
} from "./logic.ts";
import { AvailableModels, ModelChoices } from "./ModelChoices.tsx";
import { ScheduledBackups } from "./ScheduledBackups.tsx";
import { generalSettingsKey, SettingButtons, useSettingEditor } from "./SettingEditor.tsx";
import { UsagePanel } from "./Usage.tsx";

function useSettings() {
	return useQuery({ queryKey: generalSettingsKey, queryFn: admin.settings });
}

function Region() {
	const { language, setLanguage } = useLanguage();
	const t = useT();
	const settings = useSettings();
	return (
		<>
			<p>{t("nav.language")}</p>
			<SegmentedControl
				fullWidth
				options={languageOptions(t)}
				ariaLabel={t("nav.language")}
				value={language}
				onChange={setLanguage}
			/>
			<Loaded query={settings}>
				{({ preferences }) => (
					<PreferencesForm preferences={preferences} reload={() => void settings.refetch()} />
				)}
			</Loaded>
		</>
	);
}

function Appearance() {
	const [resume, changeResume] = useState(resumeEnabled);
	const t = useT();
	const toast = useToast();
	// The head script validates both values. Keep the document as the page-lifetime
	// source of truth when this panel unmounts and storage is unavailable.
	const [value, setValue] = useState(() => {
		const { theme, textSize } = document.documentElement.dataset;
		return { theme: theme ?? "light", textSize: textSize ?? "standard" };
	});
	function apply(next: typeof value) {
		Object.assign(document.documentElement.dataset, next);
		setValue(next);
		try {
			localStorage.setItem("my-network.appearance", JSON.stringify(next));
		} catch {
			toast.success(t("admin.appearanceOptions.applied"), { id: "appearance" });
			return;
		}
		toast.success(t("admin.saved"), { id: "appearance" });
	}
	return (
		<>
			<p>{t("admin.appearanceOptions.browserOnly")}</p>
			<p>{t("admin.appearanceOptions.theme")}</p>
			<SegmentedControl
				fullWidth
				className="max-sm:[&_label]:px-1"
				ariaLabel={t("admin.appearanceOptions.theme")}
				value={value.theme}
				options={[
					{ value: "light", label: t("admin.appearanceOptions.light") },
					{ value: "dark", label: t("admin.appearanceOptions.dark") },
					{ value: "system", label: t("admin.appearanceOptions.system") },
				]}
				onChange={(theme) => apply({ ...value, theme })}
			/>
			<p>{t("admin.appearanceOptions.textSize")}</p>
			<SegmentedControl
				fullWidth
				className="max-sm:[&_label]:px-1"
				ariaLabel={t("admin.appearanceOptions.textSize")}
				value={value.textSize}
				options={[
					{ value: "standard", label: t("admin.appearanceOptions.standard") },
					{ value: "large", label: t("admin.appearanceOptions.large") },
					{ value: "extra-large", label: t("admin.appearanceOptions.extraLarge") },
				]}
				onChange={(textSize) => apply({ ...value, textSize })}
			/>
			<Switch
				checked={resume === true}
				disabled={resume === null}
				label={t("admin.appearanceOptions.resume")}
				ariaLabel={t("admin.appearanceOptions.resume")}
				description={
					resume === null
						? t("admin.appearanceOptions.blocked")
						: t("admin.appearanceOptions.remember")
				}
				onCheckedChange={(checked) => changeResume(setResume(checked))}
			/>
		</>
	);
}

function PreferencesForm({
	preferences,
	reload,
}: {
	preferences: Preferences;
	reload: () => void;
}) {
	const t = useT();
	const editor = useSettingEditor({
		section: "preferences",
		snapshot: preferences,
		fields: { ...preferences, defaultRegion: String(preferences.defaultRegion) },
		reason: "preferences_changed",
		schema: preferencesInputSchema,
		send: admin.preferences,
		refresh: "all",
	});
	const { value, change, hint, isPending } = editor;
	const valid = preferencesInputSchema.safeParse(value).success;
	return (
		<TextLimitScope>
			{editor.notice}
			<div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
				<Select
					disabled={isPending}
					label={t("admin.language")}
					value={value.language}
					options={languageOptions(t)}
					hint={hint(
						"language",
						<span lang={toHtmlLang(preferences.language)}>
							{t(preferences.language === "en" ? "nav.langEn" : "nav.langZhTw")}
						</span>,
					)}
					onValueChange={(language) => change({ language: language as UiLanguage })}
				/>
				<TextField
					disabled={isPending}
					label={t("admin.region")}
					hint={hint("defaultRegion") || t("admin.iso")}
					error={!valid && t("admin.invalidRegion")}
					value={value.defaultRegion}
					maxLength={2}
					onValueChange={(code) => change({ defaultRegion: code.toUpperCase() })}
				/>
			</div>
			<Switch
				label={t("admin.showLocalNumbers")}
				checked={value.showLocalNumbers}
				disabled={isPending}
				description={hint(
					"showLocalNumbers",
					t(preferences.showLocalNumbers ? "admin.on" : "admin.off"),
				)}
				onCheckedChange={(showLocalNumbers) => change({ showLocalNumbers })}
			/>
			<Failure
				error={editor.error}
				reload={() => {
					editor.reset();
					reload();
				}}
			/>
			{!editor.dirty && <p>{t("cards.unchanged")}</p>}
			<SettingButtons
				editor={editor}
				disabled={!valid}
				onSave={() => editor.submit({ ...preferencesInputSchema.parse(value), base: preferences })}
			/>
		</TextLimitScope>
	);
}

function ResearchForm({ research }: { research: ResearchSetting }) {
	const t = useT();
	const search = useSearch();
	const editor = useSettingEditor({
		section: "research",
		snapshot: research,
		fields: research,
		reason: "research_changed",
		schema: researchSettingSchema,
		send: researchApi.save,
		refresh: "settings",
	});
	useEffect(() => {
		if (new URLSearchParams(search).get("panel") === "research" && !hasOpenDialog()) {
			const control = document.getElementById("research");
			control?.focus();
			control?.scrollIntoView({ block: "center" });
		}
	}, [search]);
	return (
		<section
			aria-label={t("admin.publicResearch")}
			className="grid gap-3 border-t border-hairline pt-4"
		>
			{editor.notice}
			<Switch
				id="research"
				label={t("admin.publicResearch")}
				checked={editor.value.enabled}
				disabled={editor.isPending}
				onCheckedChange={(enabled) => editor.change({ enabled })}
			/>
			<p>{t("admin.researchData")}</p>
			{editor.hint("enabled", t(research.enabled ? "admin.on" : "admin.off"))}
			<Failure error={editor.error} />
			<SettingButtons
				editor={editor}
				label={t("admin.applyResearch")}
				onSave={() => editor.submit({ ...editor.value, base: research })}
			/>
		</section>
	);
}

function AI() {
	const consent = useQuery(researchSettings);
	const settings = useSettings();
	const t = useT();
	return (
		<>
			<Loaded query={settings}>
				{({ ai, aiModels, followupWording }) => (
					<>
						<Provider view={ai} models={aiModels} reload={() => void settings.refetch()} />
						<WordingSetting saved={followupWording} />
					</>
				)}
			</Loaded>
			<div className="grid gap-2 border-t border-hairline pt-4">
				<h3 className="font-semibold text-ink-primary">{t("admin.disclosure")}</h3>
				<p>{t("admin.cardData")}</p>
				<p>{t("admin.searchData")}</p>
				<p>{t("admin.tagData")}</p>
			</div>
			<Loaded query={consent}>{({ research }) => <ResearchForm research={research} />}</Loaded>
			<UsagePanel />
		</>
	);
}

function WordingSetting({ saved }: { saved: SettingsData["followupWording"] }) {
	const t = useT();
	const editor = useSettingEditor({
		section: "followupWording",
		snapshot: saved,
		fields: saved,
		reason: "wording_changed",
		schema: followupWordingSchema,
		send: admin.followupWording,
		refresh: "settings",
	});
	const label = t("admin.wording");
	return (
		<fieldset aria-label={label} className="grid min-w-0 gap-3 border-t border-hairline pt-4">
			{editor.notice}
			<Switch
				label={label}
				ariaLabel={label}
				checked={editor.value.enabled}
				disabled={editor.isPending}
				description={
					<>
						{t("admin.wordingData")}{" "}
						{editor.hint("enabled", t(saved.enabled ? "admin.on" : "admin.off"))}
					</>
				}
				onCheckedChange={(enabled) => editor.change({ enabled })}
			/>
			<Failure error={editor.error} />
			{editor.dirty && (
				<SettingButtons
					editor={editor}
					onSave={() => editor.submit({ ...editor.value, base: saved })}
				/>
			)}
		</fieldset>
	);
}

interface ProviderProps {
	view: AiSettingsView;
	models: SettingsData["aiModels"];
	reload: () => void;
}

/** A model change keeps the list, while a connection change invalidates it. */
function useProviderForm(view: AiSettingsView) {
	const save = useSettingEditor({
		section: "ai",
		snapshot: view,
		fields: aiDraft(view),
		reason: "ai_changed",
		schema: aiBaseSchema,
		send: admin.ai,
		refresh: "settings",
	});
	const { value, dirty: draft } = save;
	// If another device switched AI off, saving would silently discard the edited model.
	const needsProvider = !view.provider && !value.provider && draft && !!value.model;
	const online = useOnline();
	const { input, missingKey, invalidUrl, valid, replace, addressChanged } = aiForm(view, value);

	const client = useQueryClient();
	const refreshUsage = {
		onSettled: () =>
			void client.invalidateQueries({ queryKey: [...queryKeys.dashboard, "ai-usage"] }),
	};
	const check = useAction(admin.check, "none");
	const locked = view.fromEnvironment;
	const listing = useAction(
		() =>
			admin.listAiModels(locked ? { provider: view.provider, apiKey: null, baseUrl: null } : input),
		"none",
	);
	const canList =
		online &&
		!save.isPending &&
		!check.isPending &&
		(locked ||
			(!invalidUrl && !missingKey && (!value.clear || value.provider === "openai-compatible")));
	const change = (patch: Partial<typeof value>) => {
		const edit = aiEdit(view, value, patch);
		save.change(edit.patch, edit.pin);
		check.reset();
		if ("provider" in patch || "key" in patch || "baseUrl" in patch || "clear" in patch)
			listing.reset();
	};
	const resetDraft = () => {
		save.reset();
		listing.reset();
		check.reset();
	};
	const selectModel =
		locked || save.isPending || check.isPending
			? undefined
			: (model: string) => change({ model, modelTyped: false });

	return {
		view,
		submit: () => {
			listing.reset();
			save.submit({ ...input, base: aiBase(view) });
		},
		draft,
		value,
		change,
		resetDraft,
		locked,
		online,
		save,
		check,
		listing,
		refreshUsage,
		canList,
		selectModel,
		missingKey,
		invalidUrl,
		needsProvider,
		valid: valid && !needsProvider,
		replace,
		addressChanged,
	};
}

type ProviderForm = ReturnType<typeof useProviderForm>;

function ProviderModels({ form, models }: { form: ProviderForm; models: ProviderProps["models"] }) {
	const t = useT();
	const { view, value, locked, change, selectModel } = form;
	const { language } = useLanguage();
	const suggestions = value.provider ? modelSuggestions(models[value.provider], language) : [];
	return (
		<>
			<div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
				<Select
					label={t("admin.provider")}
					error={form.needsProvider && t("common.required")}
					hint={form.save.hint(
						"provider",
						view.provider ? t(`admin.providers.${view.provider}`) : t("admin.off"),
					)}
					value={value.provider ?? ""}
					onValueChange={(provider) =>
						change(changeProvider(value, provider ? (provider as AiProvider) : null, models, view))
					}
					options={[
						{ value: "", label: t("admin.off") },
						...AI_PROVIDERS.map((value) => ({ value, label: t(`admin.providers.${value}`) })),
					]}
				/>
				{(value.provider || form.needsProvider || (form.save.refused && value.model)) && (
					<TextField
						hint={form.save.hint("model")}
						label={t("admin.model")}
						value={value.model}
						maxLength={200}
						error={
							!locked &&
							(!value.model.trim()
								? t("common.required")
								: value.model.trim().length > 200 && t("admin.modelTooLong"))
						}
						onValueChange={(model) => change({ model, modelTyped: true })}
					/>
				)}
			</div>
			{value.provider &&
				(suggestions.length ? (
					<div className="grid min-w-0 grid-cols-1 gap-1.5">
						<h3 className="font-medium text-ink-primary">{t("admin.suggestedModels")}</h3>
						<ModelChoices
							label={t("admin.suggestedModels")}
							items={suggestions}
							current={value.model}
							onSelect={selectModel}
						/>
					</div>
				) : (
					<p>{t("admin.serverModels")}</p>
				))}
		</>
	);
}

function ProviderConnection({ form }: { form: ProviderForm }) {
	const t = useT();
	const { view, value, change, locked, invalidUrl, addressChanged, missingKey } = form;
	const keyState = t(view.hasApiKey ? "admin.configured" : "admin.unset");
	return (
		<>
			{value.provider === "openai-compatible" && (
				<TextField
					label={t("admin.base")}
					hint={form.save.hint("baseUrl")}
					type="url"
					value={value.baseUrl}
					error={!locked && invalidUrl && t("admin.invalidUrl")}
					onValueChange={(baseUrl) => change({ baseUrl })}
				/>
			)}
			{value.provider !== "openai-compatible" && form.save.hint("baseUrl") && (
				<p>
					{t("admin.base")} · {value.baseUrl || t("admin.unset")} · {form.save.hint("baseUrl")}
				</p>
			)}
			{addressChanged && !locked && (
				<p role="status" className="text-danger-700">
					{t("admin.addressWarning")}
				</p>
			)}
			{locked ? (
				<Facts rows={[[t("admin.key"), keyState]]} />
			) : (
				value.provider && (
					<>
						<TextField
							type="password"
							label={t("admin.key")}
							autoComplete="new-password"
							maxLength={500}
							disabled={value.clear}
							hint={keyState}
							error={missingKey && t("common.required")}
							value={value.key}
							onValueChange={(key) => change({ key })}
						/>
						{view.hasApiKey && (
							<Checkbox
								label={t("admin.clearKey")}
								checked={value.clear}
								onCheckedChange={(clear) => change({ clear, key: "" })}
							/>
						)}
					</>
				)
			)}
		</>
	);
}

function ProviderModelList({ form }: { form: ProviderForm }) {
	const t = useT();
	const { value, listing, canList, selectModel, refreshUsage } = form;
	if (!value.provider) return null;
	return (
		<>
			<LimitButton
				variant="secondary"
				className="sm:justify-self-start"
				loading={listing.isPending}
				disabled={!canList}
				onClick={() => listing.mutate(undefined, refreshUsage)}
			>
				{t("admin.listModels")}
			</LimitButton>
			{listing.isPending && <Skeleton variant="line" />}
			{listing.error && (
				<ErrorState
					compact
					actionError={listing.error}
					title={t("admin.listFailed")}
					description={errorText(t, listing.error)}
					onRetry={canList ? () => listing.mutate(undefined, refreshUsage) : undefined}
				/>
			)}
			{listing.data?.provider === value.provider && (
				<AvailableModels
					models={listing.data.models}
					current={value.model}
					onSelect={selectModel}
				/>
			)}
		</>
	);
}

function ProviderActions({ form, reload }: { form: ProviderForm; reload: () => void }) {
	const t = useT();
	const confirm = useConfirm();
	const { locked, draft, save, check, valid, replace, resetDraft } = form;
	return (
		<>
			{!locked && (
				<>
					<Failure
						error={save.error}
						reload={() => {
							resetDraft();
							reload();
						}}
					/>
					{!draft && <p>{t("cards.unchanged")}</p>}
					<SettingButtons
						editor={save}
						disabled={!valid || check.isPending}
						onDiscard={resetDraft}
						onSave={async () => {
							if (
								replace &&
								!(await confirm({
									title: t("admin.replaceKey"),
									description: t("admin.keyWarning"),
									tone: "danger",
								}))
							)
								return;
							form.submit();
						}}
					/>
				</>
			)}
			{draft && !save.isPending && !save.refused && (
				<Button variant="secondary" className="sm:justify-self-start" onClick={resetDraft}>
					{t("common.cancel")}
				</Button>
			)}
		</>
	);
}

function ProviderCheck({ form }: { form: ProviderForm }) {
	const t = useT();
	const { check, view, online, draft, save, refreshUsage } = form;
	const result = check.isPending ? undefined : check.data;
	return (
		<>
			<Button
				className="sm:justify-self-start"
				variant="secondary"
				loading={check.isPending}
				disabled={!online || !!draft || !view.provider || save.isPending}
				onClick={() => check.mutate(undefined, refreshUsage)}
			>
				{t("admin.test")}
			</Button>
			<p>{t("admin.billed")}</p>
			<Failure error={check.error} />
			<output aria-live="polite" className="text-success-700 empty:sr-only">
				{result &&
					t("admin.latency", {
						provider: t(`admin.providers.${result.provider}`),
						model: result.model,
						ms: result.latencyMs,
					})}
			</output>
		</>
	);
}

function Provider({ view, models, reload }: ProviderProps) {
	const t = useT();
	const form = useProviderForm(view);
	const { locked, save, check } = form;
	return (
		<TextLimitScope>
			{locked && (
				<p className="rounded-xl bg-surface-tint p-3 text-brand-700">{t("admin.environment")}</p>
			)}
			{save.notice}
			<fieldset
				disabled={locked || save.isPending || check.isPending}
				className="grid min-w-0 grid-cols-1 gap-4"
			>
				<ProviderModels form={form} models={models} />
				<ProviderConnection form={form} />
			</fieldset>
			<ProviderModelList form={form} />
			<ProviderActions form={form} reload={reload} />
			<ProviderCheck form={form} />
		</TextLimitScope>
	);
}

function Thresholds({
	face,
	model,
	reload,
}: {
	face: FaceSettings;
	model: string | null;
	reload: () => void;
}) {
	const t = useT();
	const fields = (values: FaceSettings) => ({
		suggestThreshold: String(values.suggestThreshold),
		strongThreshold: String(values.strongThreshold),
	});
	const editor = useSettingEditor({
		section: "face",
		snapshot: face,
		fields: fields(face),
		reason: "face_changed",
		schema: faceSettingsInputSchema,
		send: admin.face,
		refresh: "all",
	});
	const { value } = editor;
	const input = {
		suggestThreshold: Number(value.suggestThreshold),
		strongThreshold: Number(value.strongThreshold),
	};
	const valid =
		!!value.suggestThreshold &&
		!!value.strongThreshold &&
		faceSettingsInputSchema.safeParse(input).success;
	const apply = (suggestion: FaceSettings) =>
		editor.submit({ ...suggestion, base: face }, () =>
			editor.change(fields(suggestion), ["suggestThreshold", "strongThreshold"]),
		);
	return (
		<>
			{editor.notice}
			<div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
				{(["suggestThreshold", "strongThreshold"] as const).map((key) => (
					<TextField
						key={key}
						disabled={editor.isPending}
						type="number"
						min={0}
						max={1}
						step="any"
						label={t(`admin.${key}`)}
						value={value[key]}
						hint={editor.hint(key)}
						onValueChange={(v) => editor.change({ [key]: v })}
					/>
				))}
			</div>
			<p className={valid ? "" : "text-danger-700"}>{t("admin.thresholdHint")}</p>
			<Failure
				error={editor.error}
				reload={() => {
					editor.reset();
					reload();
				}}
			/>
			{!editor.dirty && <p>{t("cards.unchanged")}</p>}
			<SettingButtons
				editor={editor}
				disabled={!valid}
				onSave={() => editor.submit({ ...input, base: face })}
			/>
			{model && (
				<FaceCalibrationPanel key={model} current={face} saving={editor.isPending} apply={apply} />
			)}
		</>
	);
}

function UnmatchedRow({ face }: { face: UnmatchedFace }) {
	const t = useT();
	const online = useOnline();
	const confirm = useConfirm();
	const remove = useAction(() => admin.removeUnmatchedFace(face.faceId), "all");
	const name = joinBilingual(face.name) || face.nickname || t("admin.unnamed");
	return (
		<li className="py-3">
			<div className="flex items-center gap-3">
				<Avatar name={name} src={face.cropSha ? blobUrl(face.cropSha) : null} size={56} />
				<Link
					className="min-w-0 flex-1 font-medium text-brand-700 underline"
					href={`/people/${face.personId}`}
				>
					{name}
				</Link>
				<Button
					variant="ghost"
					className="shrink-0 text-danger-700"
					disabled={!online}
					loading={remove.isPending}
					onClick={async () => {
						if (
							await confirm({
								title: t("admin.removeFace"),
								description: t("admin.removeFaceHint", { name }),
								tone: "danger",
							})
						)
							remove.mutate();
					}}
				>
					{t("admin.removeFace")}
				</Button>
			</div>
			<Failure error={remove.error} />
		</li>
	);
}

function UnmatchedFaces() {
	const t = useT();
	const [open, setOpen] = useState(false);
	const faces = useQuery({
		queryKey: [...queryKeys.settings, "unmatched"],
		queryFn: admin.unmatchedFaces,
		enabled: open,
	});
	return (
		<div>
			<Button variant="secondary" aria-expanded={open} onClick={() => setOpen(!open)}>
				{t(open ? "admin.hideUnmatched" : "admin.showUnmatched")}
			</Button>
			{open && (
				<Loaded query={faces}>
					{(rows) => (
						<>
							<p className="mt-3">{t("admin.unmatchedHint")}</p>
							<ul className="divide-y divide-hairline" aria-label={t("admin.unmatchedFaces")}>
								{rows.map((face) => (
									<UnmatchedRow key={face.faceId} face={face} />
								))}
							</ul>
						</>
					)}
				</Loaded>
			)}
		</div>
	);
}

function Face() {
	const t = useT();
	const settings = useSettings();
	const models = useQuery({
		queryKey: [...queryKeys.settings, "models"],
		queryFn: admin.models,
		refetchInterval: (query) => (query.state.data?.state === "downloading" ? 1000 : false),
	});
	const install = useAction(admin.install);
	return (
		<>
			<p>{t("admin.source")}</p>
			<Loaded query={models}>
				{(status) => (
					<>
						<Facts
							rows={[
								[t("admin.mode"), t(`admin.modes.${status.mode}`)],
								[
									t("admin.state"),
									<Badge key="state" tone={status.state === "ready" ? "success" : "neutral"}>
										{t(`admin.states.${status.state}`)}
									</Badge>,
								],
								[t("admin.model"), status.model ?? "—"],
								[t("admin.folder"), status.modelDir],
							]}
						/>
						<p>{t("admin.modeHint")}</p>
						<h3 className="font-medium text-ink-primary">{t("admin.confirmedFaces")}</h3>
						<Facts
							rows={[
								[t("admin.currentFaces"), status.confirmed.current],
								[t("admin.pendingFaces"), status.confirmed.pending],
								[t("admin.unmatchedFaces"), status.confirmed.unmatched],
							]}
						/>
						{status.confirmed.unmatched > 0 && <UnmatchedFaces />}
						{status.progress && (
							<div>
								<progress
									aria-label={t("admin.install")}
									className="w-full"
									value={status.progress.received}
									max={status.progress.total}
								/>
								{bytes(status.progress.received)} / {bytes(status.progress.total)}
							</div>
						)}
						{status.error && (
							<p role="alert" className="text-danger-700">
								{storedErrorText(t, status.error)}
							</p>
						)}
						{status.state !== "ready" && (
							<Save
								disabled={status.mode === "off" || status.state === "downloading"}
								pending={install.isPending}
								label={t("admin.install")}
								onClick={() => install.mutate()}
							/>
						)}
						<Failure error={install.error} />
					</>
				)}
			</Loaded>
			<Loaded query={settings}>
				{({ face }) => (
					<Thresholds
						face={face}
						model={models.data?.model ?? null}
						reload={() => void settings.refetch()}
					/>
				)}
			</Loaded>
		</>
	);
}

function Storage() {
	const t = useT();
	const storage = useStorage();
	return (
		<Loaded query={storage}>
			{(s) => (
				<>
					<p>{t(s.backend === "local" ? "admin.local" : "admin.hosted")}</p>
					<Facts
						rows={[
							[
								t("admin.backend"),
								t(s.backend === "local" ? "admin.localStorage" : "admin.supabaseStorage"),
							],
							[t("admin.database"), s.database.location],
							[t("admin.databaseSize"), bytes(s.database.bytes)],
							[t("admin.files"), s.files.location],
							[t("admin.fileCount"), s.files.count],
							[t("admin.fileSize"), bytes(s.files.bytes)],
							[t("admin.free"), bytes(s.freeBytes)],
							[t("admin.max"), bytes(s.maxUploadBytes)],
						]}
					/>
					<ScheduledBackups />
				</>
			)}
		</Loaded>
	);
}

function About() {
	const settings = useSettings();
	const t = useT();
	const { language } = useLanguage();
	const check = useAction(admin.releaseCheck, "none");
	const { isPending, error } = check;
	const result = isPending ? undefined : check.data;
	const latest = result && "latest" in result ? result.latest : undefined;
	return (
		<Loaded query={settings}>
			{({ version, timeZone }) => (
				<>
					<p>{t("admin.serverVersion", { version })}</p>
					<p>{t("admin.releasePrivacy")}</p>
					{/* Keep keyboard focus while useAction blocks repeat submissions. */}
					<Button
						className="sm:justify-self-start aria-disabled:cursor-not-allowed aria-disabled:opacity-55"
						aria-disabled={isPending}
						aria-busy={isPending}
						onClick={() => check.mutate()}
					>
						{t(isPending ? "admin.releaseChecking" : "admin.releaseCheck")}
					</Button>
					<output aria-live="polite" className="wrap-anywhere empty:sr-only">
						{!isPending &&
							error &&
							errorText(t, error, {
								rate_limited: "admin.releaseLimited",
								upstream_timeout: "admin.releaseFailed",
								upstream_failed: "admin.releaseFailed",
							})}
						{result &&
							t(`admin.release.${result.result}`, {
								current: result.current,
								tag: latest?.tag ?? "",
								date: latest
									? formatDate(localDate(timeZone, new Date(latest.publishedAt)), language)
									: "",
							})}
						{result?.result === "newer" && (
							<>
								{" "}
								<a
									className="inline-flex min-h-11 min-w-11 items-center justify-center font-medium text-brand-700 underline"
									href={result.latest.url}
									target="_blank"
									rel="noopener noreferrer"
								>
									{t("admin.releaseNotes")}
								</a>
							</>
						)}
					</output>
				</>
			)}
		</Loaded>
	);
}

const sections = [
	["regionTitle", Languages, Region],
	["appearance", Palette, Appearance],
	["ai", Sparkles, AI],
	["google", ContactRound, Google],
	["line", MessageCircle, Line],
	["face", ScanFace, Face],
	["tokens", KeyRound, Tokens],
	["devices", Monitor, Devices],
	["pass", ShieldCheck, Passphrase],
	["calendar", CalendarDays, Calendar],
	["storage", HardDrive, Storage],
	["about", Info, About],
] as const;

export default function Settings() {
	const t = useT();
	const search = useSearch();
	const params = new URLSearchParams(search);
	const current = params.get("section");
	const usage = current === "ai" && params.get("panel") === "usage";
	const [desktop, setDesktop] = useState(() => window.matchMedia("(min-width: 768px)").matches);
	useEffect(() => {
		const media = window.matchMedia("(min-width: 768px)");
		const update = () => setDesktop(media.matches);
		media.addEventListener("change", update);
		return () => media.removeEventListener("change", update);
	}, []);
	const active = sections.find(([key]) => key === current)?.[0];
	const previousSection = useRef(active);
	const detail = !desktop && !!active;
	usePageHeader({ title: t("nav.settings"), back: detail ? "/settings" : false });
	useLayoutEffect(() => {
		const previous = previousSection.current;
		previousSection.current = active;
		if (hasOpenDialog()) return;
		if (usage) document.getElementById("usage")?.scrollIntoView();
		else if (desktop && active) document.getElementById(active)?.scrollIntoView();
		else if (!desktop && previous && !active) {
			document.querySelector<HTMLAnchorElement>(`a[href="/settings?section=${previous}"]`)?.focus();
		} else {
			window.scrollTo(0, 0);
			if (!desktop && active && previous !== active)
				document.getElementById(active)?.querySelector("h2")?.focus({ preventScroll: true });
		}
	}, [active, desktop, usage]);
	const logout = useAction(admin.logout, "session");
	const confirm = useConfirm();
	const online = useOnline();
	return (
		<div className="grid grid-cols-1 items-start gap-6 xl:grid-cols-[18rem_minmax(0,1fr)]">
			{!detail && (
				<div className="grid gap-4 xl:sticky xl:top-20">
					<Card padding="none" className="divide-y divide-hairline">
						{sections.map(([key, Icon]) => (
							<ListRow
								key={key}
								title={<span className="whitespace-normal">{t(`admin.${key}`)}</span>}
								href={`/settings?section=${key}`}
								onClick={() => {
									if (!desktop || hasOpenDialog()) return;
									const panel = document.getElementById(key);
									panel?.scrollIntoView();
									panel?.querySelector("h2")?.focus({ preventScroll: true });
								}}
								leading={<Icon aria-hidden="true" className="size-5 text-brand-700" />}
								className={key === current ? "bg-surface-tint" : ""}
							/>
						))}
					</Card>
					<Button
						leadingIcon={LogOut}
						variant="secondary"
						disabled={!online}
						loading={logout.isPending}
						onClick={async () => {
							if (
								await confirm({
									title: t("auth.signOut"),
									description: await signOutDescription(t, t("admin.signout")),
								})
							)
								logout.mutate();
						}}
					>
						{t("auth.signOut")}
					</Button>
					<Failure error={logout.error} />
				</div>
			)}
			<div className="grid min-w-0 grid-cols-1 gap-6">
				{sections.map(
					([key, Icon, Component]) =>
						(desktop || key === current) && (
							<Panel id={key} key={key} title={t(`admin.${key}`)} icon={Icon}>
								<Component />
							</Panel>
						),
				)}
			</div>
		</div>
	);
}

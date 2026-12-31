import { useT } from "../../i18n/index.tsx";
import { Button, Checkbox } from "../../ui/index.ts";
import { useUploadFocus } from "../../ui/recoveryFocus.tsx";
import { FileField, Save } from "./common.tsx";
import { type Options, walletQuery } from "./wallet.ts";

export function Radios<T extends string>({
	label,
	items,
	value,
	change,
}: {
	label: string;
	items: [T, string][];
	value: T | null;
	change: (next: T) => void;
}) {
	return (
		<fieldset className="min-w-0">
			<legend className="font-medium text-ink-primary">{label}</legend>
			{items.map(([key, text]) => (
				<label
					key={key}
					className="flex min-h-11 cursor-pointer items-center gap-3 text-base text-ink-primary"
				>
					<input
						className="size-5 shrink-0 accent-brand-700"
						type="radio"
						name={label}
						value={key}
						checked={value === key}
						onChange={() => change(key)}
					/>
					{text}
				</label>
			))}
		</fieldset>
	);
}

export function WalletOptions({
	options,
	change,
	file,
	pick,
	again,
	longCount,
	busy,
	percent,
	cancel,
	preview,
}: {
	options: Options;
	change: (next: Options) => void;
	file: File | undefined;
	pick: (file: File | undefined) => void;
	again: boolean;
	longCount: number | undefined;
	busy: boolean;
	percent: number | undefined;
	cancel: () => void;
	preview: (query: string) => void;
}) {
	const t = useT();
	const focus = useUploadFocus(busy || percent !== undefined);
	const { categories } = options;
	const { query, tooLong } = walletQuery(options);
	const checked = categories.filter((c) => c.selected).length;
	return (
		<>
			<p>{t("wallet.source")}</p>
			<fieldset disabled={busy} className="grid min-w-0 grid-cols-1 gap-2">
				<FileField
					key={again ? "preview" : "file"}
					label={t("wallet.file")}
					file={file}
					onPick={pick}
					accept=".zip,.json,application/zip,application/json"
				/>
				{again && !file && <p>{t("wallet.repick")}</p>}
				<Checkbox
					label={t("wallet.date")}
					checked={options.useCreationDate}
					onCheckedChange={(useCreationDate) => change({ ...options, useCreationDate })}
				/>
				{categories.length > 0 ? (
					<fieldset className="min-w-0">
						<legend className="font-medium text-ink-primary">{t("wallet.categories")}</legend>
						<Checkbox
							label={t("wallet.all")}
							checked={checked === categories.length}
							indeterminate={checked > 0 && checked < categories.length}
							onCheckedChange={(selected) =>
								change({ ...options, categories: categories.map((c) => ({ ...c, selected })) })
							}
						/>
						<div className="grid grid-cols-1 gap-x-4 sm:grid-cols-2 lg:grid-cols-3">
							{categories.map(({ name, count, selected }, index) => (
								<Checkbox
									key={name}
									label={t("wallet.category", { name, count })}
									checked={selected}
									onCheckedChange={(next) =>
										change({
											...options,
											categories: categories.map((c, i) =>
												i === index ? { ...c, selected: next } : c,
											),
										})
									}
								/>
							))}
						</div>
					</fieldset>
				) : (
					!again && (
						<Checkbox
							label={t("wallet.all")}
							checked={!!options.allCategories}
							onCheckedChange={(allCategories) => change({ ...options, allCategories })}
						/>
					)
				)}
				{longCount !== undefined && (
					<Radios
						label={t("wallet.notes", { count: longCount })}
						items={[
							["omitBackground", t("wallet.omitBackground")],
							["skip", t("wallet.skip")],
						]}
						value={options.longNotes}
						change={(longNotes) => change({ ...options, longNotes })}
					/>
				)}
				{tooLong && <p role="alert">{t("wallet.tooLong")}</p>}
				{percent === undefined && (
					<Save
						ref={focus.start}
						label={t(again ? "wallet.again" : "wallet.preview")}
						pending={false}
						disabled={!file?.size || tooLong}
						onClick={() => preview(query)}
					/>
				)}
			</fieldset>
			{percent !== undefined && (
				<div className="grid gap-2">
					<progress className="w-full" aria-label={t("admin.upload")} max={100} value={percent} />
					<p aria-live="polite">
						{percent === 100 ? t("wallet.reading") : `${t("admin.upload")} ${percent}%`}
					</p>
					<Button
						className="justify-self-start"
						variant="secondary"
						onClick={() => {
							focus.onCancel();
							cancel();
						}}
					>
						{t("common.cancel")}
					</Button>
				</div>
			)}
		</>
	);
}

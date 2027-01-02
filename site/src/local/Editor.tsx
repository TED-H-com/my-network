import { ArrowLeft, Camera, Download, ImagePlus, Minus, Plus, Save, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { matchKey } from "../../../src/shared/bilingual.ts";
import { AppError } from "../../../src/shared/errors.ts";
import type { UiLanguage } from "../../../src/shared/vocab.ts";
import { Button } from "../../../src/web/ui/Button.tsx";
import {
	blankRole,
	contactSchema,
	displayName,
	downloadContacts,
	type LocalContact,
	type LocalRole,
	type Translate,
} from "./contacts.ts";
import { Photo, PhotoInput, preparePhoto } from "./Photos.tsx";
import { changeContact } from "./storage.ts";

type Job = { file: File; id: string; side: "photo" | "back" };
interface Props {
	initial: LocalContact;
	existing: boolean;
	image: File | null;
	contacts: LocalContact[];
	t: Translate;
	language: UiLanguage;
	onCancel: () => void;
	onSaved: (contact: LocalContact) => void;
}
function patchRole(p: LocalContact, id: string, patch: Partial<LocalRole>) {
	return { ...p, roles: p.roles.map((r) => (r.id === id ? { ...r, ...patch } : r)) };
}
const roleFields = [
	["company", "公司或組織", "Organization"],
	["companyLatin", "英文公司或組織", "Organization · Latin"],
	["title", "職稱", "Title"],
	["titleLatin", "英文職稱", "Title · Latin"],
	["mobile", "手機", "Mobile"],
	["phone", "電話與分機", "Phone and extension"],
	["email", "電子郵件", "Email"],
	["website", "網站", "Website"],
	["address", "地址", "Address"],
	["addressLatin", "英文地址", "Address · Latin"],
] as const;

function useScan(
	job: Job | null,
	setJob: (job: Job | null) => void,
	edit: (updater: (p: LocalContact) => LocalContact) => void,
) {
	const [progress, setProgress] = useState(0);
	const [result, setResult] = useState<{
		id: string;
		status: "image" | "failed" | "review";
		raw: string;
	}>();
	useEffect(() => {
		if (!job) return;
		const { file, id, side } = job;
		const cancel = new AbortController();
		let current = true;
		setProgress(0);
		setResult(undefined);
		async function read() {
			let decoded = false;
			try {
				const { photo, scan } = await preparePhoto(file);
				if (!current) return;
				decoded = true;
				edit((p) => patchRole(p, id, { [side]: photo }));
				const [{ scanCard }, { fillRole }] = await Promise.all([
					import("../scan/index.ts"),
					import("./applyRead.ts"),
				]);
				if (!current) return;
				const { fields, text, qr } = await scanCard(
					scan,
					(fraction) => {
						if (current) setProgress(fraction);
					},
					cancel.signal,
				);
				if (!current) return;
				// A new scan can fill a blank field, never overwrite a correction.
				edit((p) => {
					const role = p.roles.find((r) => r.id === id);
					if (!role) return p;
					const extra = fillRole(role, fields, text, qr);
					return patchRole(
						{
							...p,
							name: p.name || fields.name?.slice(0, 500) || "",
							nameLatin: p.nameLatin || fields.nameLatin?.slice(0, 500) || "",
							note: p.note || fields.note?.slice(0, 10000) || "",
						},
						id,
						extra,
					);
				});
				setResult({ id, status: "review", raw: [text, ...qr].filter(Boolean).join("\n\n") });
			} catch {
				if (current) setResult({ id, status: decoded ? "failed" : "image", raw: "" });
			} finally {
				if (current) setJob(null);
			}
		}
		void read();
		return () => {
			current = false;
			cancel.abort();
		};
	}, [job, edit, setJob]);
	return { progress, result };
}

export function Editor({
	initial,
	existing,
	image,
	contacts,
	t,
	language,
	onCancel,
	onSaved,
}: Props) {
	const [p, edit] = useState(initial);
	const [job, setJob] = useState<Job | null>(
		image && initial.roles[0] ? { file: image, id: initial.roles[0].id, side: "photo" } : null,
	);
	const { progress, result } = useScan(job, setJob, edit);
	const [error, setError] = useState("");
	const [busy, setBusy] = useState(false);
	const message = useRef<HTMLParagraphElement>(null);
	useEffect(() => {
		if (error) message.current?.focus();
	}, [error]);
	useEffect(() => {
		if (p === initial && !job) return;
		const warn = (event: BeforeUnloadEvent) => event.preventDefault();
		window.addEventListener("beforeunload", warn);
		return () => window.removeEventListener("beforeunload", warn);
	}, [p, initial, job]);

	async function submit(exportOnly = false) {
		if (job || busy) return;
		const parsed = contactSchema.safeParse(p);
		if (!parsed.success) {
			setError(
				!p.name.trim() && !p.nameLatin.trim()
					? t("請至少填寫一個姓名。", "Enter at least one name.")
					: t(
							"請檢查網站網址與欄位長度，並移除多餘換行。",
							"Check web addresses, field lengths and line breaks.",
						),
			);
			return;
		}
		if (exportOnly) {
			downloadContacts([parsed.data], language);
			return;
		}
		if (!existing) {
			const key = matchKey(displayName(p));
			if (
				key &&
				contacts.some((c) => matchKey(displayName(c)) === key) &&
				!confirm(
					t(
						"已有同名聯絡人，仍要另存新聯絡人嗎？",
						"A contact has this name. Save a separate contact?",
					),
				)
			)
				return;
		}
		setBusy(true);
		setError("");
		try {
			const saved = await changeContact(parsed.data, existing ? "update" : "create");
			onSaved(saved);
		} catch (e) {
			setError(
				e instanceof AppError && e.code === "conflict"
					? t(
							"另一個分頁已修改這筆資料。請匯出目前的草稿後重新載入。",
							"Another tab changed this contact. Export this draft before reloading.",
						)
					: t(
							"無法儲存。請檢查瀏覽器儲存權限與剩餘空間，或先匯出 .vcf。",
							"Save failed. Check storage permissions and free space, or export a .vcf first.",
						),
			);
			setBusy(false);
		}
	}
	function addRole() {
		const role = blankRole();
		edit({ ...p, roles: [...p.roles, role] });
		requestAnimationFrame(() => document.getElementById(`role-${role.id}`)?.focus());
	}
	return (
		<div className="mn-inner">
			<Button variant="ghost" leadingIcon={ArrowLeft} onClick={onCancel} disabled={busy}>
				{t("取消", "Cancel")}
			</Button>
			<form
				autoComplete="off"
				onSubmit={(event) => {
					event.preventDefault();
					void submit();
				}}
			>
				<div className="mn-title">
					<h1>
						{existing
							? t("編輯聯絡人", "Edit contact")
							: image
								? t("核對名片", "Review card")
								: t("新增聯絡人", "New contact")}
					</h1>
					<label className="mn-check">
						<input
							type="checkbox"
							checked={p.isSelf}
							onChange={(e) => edit({ ...p, isSelf: e.target.checked })}
						/>
						{t("這是我的名片", "This is my card")}
					</label>
				</div>
				<div className="mn-panel mn-fields">
					{(["name", "nameLatin"] as const).map((key) => (
						<label key={key}>
							{key === "name" ? t("姓名", "Name") : t("英文姓名", "Name · Latin")}
							<input
								value={p[key]}
								maxLength={500}
								onChange={(e) => edit({ ...p, [key]: e.target.value })}
							/>
						</label>
					))}
				</div>
				{p.roles.map((role, i) => {
					const id = role.id;
					const inputId = `scan-${id}`;
					return (
						<fieldset className="mn-panel" key={id}>
							<legend>
								{t("身分", "Role")} {i + 1}
							</legend>
							{(["photo", "back"] as const).map((side) => {
								const front = side === "photo";
								const source = role[side];
								if (!front && !role.photo && !role.back) return null;
								const picker = front ? inputId : `${inputId}-back`;
								const choose = (file: File) => setJob({ id, side, file });
								return (
									<div key={picker}>
										<div className="mn-toolbar">
											<PhotoInput id={picker} onSelect={choose} />
											<PhotoInput id={`${picker}-camera`} camera onSelect={choose} />
											<Button
												variant="secondary"
												size="sm"
												leadingIcon={Camera}
												disabled={!!job}
												onClick={() => document.getElementById(`${picker}-camera`)?.click()}
											>
												{front ? t("拍攝名片", "Scan card") : t("拍攝背面", "Scan back")}
											</Button>
											<Button
												variant="secondary"
												size="sm"
												leadingIcon={ImagePlus}
												disabled={!!job}
												onClick={() => document.getElementById(picker)?.click()}
											>
												{front
													? source
														? t("更換照片", "Replace photo")
														: t("選擇照片", "Choose photo")
													: source
														? t("更換背面", "Replace back")
														: t("選擇背面", "Choose back")}
											</Button>
											{source && (
												<Button
													variant="ghost"
													size="sm"
													leadingIcon={Minus}
													disabled={!!job}
													onClick={() => edit(patchRole(p, id, { [side]: null }))}
												>
													{front ? t("移除照片", "Remove photo") : t("移除背面", "Remove back")}
												</Button>
											)}
										</div>
										{source && (
											<Photo
												blob={source}
												alt={front ? t("名片正面", "Front of card") : t("名片背面", "Back of card")}
											/>
										)}
									</div>
								);
							})}
							{result?.id === id && (
								<div className="mn-status" role="status">
									{result.status === "image"
										? t(
												"無法開啟照片。請使用 32 MB 以內的 JPEG 或 PNG。",
												"Can't open this image. Try a JPEG or PNG under 32 MB.",
											)
										: result.status === "failed"
											? t(
													"辨識未完成。請手動輸入或連網再試。",
													"Couldn't read this card. Enter details manually or reconnect and try again.",
												)
											: result.raw
												? t(
														"請核對辨識結果。新照片只會填入空白欄位。",
														"Check all fields. A new scan only fills empty fields.",
													)
												: t(
														"未讀到文字，請重新拍攝或手動輸入。",
														"No text found. Retake the photo or enter details manually.",
													)}
									{result.raw && (
										<details>
											<summary>
												{t("檢視辨識文字與 QR 內容", "Show recognized text and QR data")}
											</summary>
											<pre>{result.raw}</pre>
										</details>
									)}
								</div>
							)}
							<div className="mn-fields">
								{roleFields.map(([key, zh, en]) => (
									<label key={key}>
										{t(zh, en)}
										<input
											id={key === "company" ? `role-${id}` : undefined}
											value={role[key]}
											maxLength={key.startsWith("address") ? 2000 : 500}
											inputMode={
												key === "mobile" || key === "phone"
													? "tel"
													: key === "email"
														? "email"
														: key === "website"
															? "url"
															: "text"
											}
											onChange={(e) => edit(patchRole(p, id, { [key]: e.target.value }))}
										/>
									</label>
								))}
							</div>
							{p.roles.length > 1 && (
								<Button
									size="sm"
									className="mn-delete"
									variant="ghost"
									disabled={!!job}
									leadingIcon={Trash2}
									onClick={() => {
										if (confirm(t("確定移除此身分與照片嗎？", "Remove this role and its photos?")))
											edit({ ...p, roles: p.roles.filter((r) => r.id !== id) });
									}}
								>
									{t("移除身分", "Remove role")}
								</Button>
							)}
						</fieldset>
					);
				})}
				<Button
					variant="secondary"
					leadingIcon={Plus}
					disabled={p.roles.length >= 100 || !!job}
					onClick={addRole}
				>
					{t("新增身分", "Add role")}
				</Button>
				<label className="mn-note">
					{t(
						"私人備註（不會出現在數位名片或公開 .vcf）",
						"Private notes · excluded from cards and public .vcf",
					)}
					<textarea
						rows={3}
						value={p.note}
						onChange={(e) => edit({ ...p, note: e.target.value })}
						maxLength={10000}
					/>
				</label>
				{error && (
					<p ref={message} tabIndex={-1} className="mn-error" role="alert">
						{error}
					</p>
				)}
				<div className="mn-toolbar mn-save">
					{job ? (
						<div className="mn-status">
							<div role="status">
								{t(
									"正在本機辨識，首次使用需要下載模型。",
									"Reading on this device. The first scan downloads the model.",
								)}{" "}
								{Math.round(progress * 100)}%
							</div>
							<progress value={progress} max="1" aria-label={t("辨識進度", "Scan progress")} />
							<Button size="sm" variant="ghost" onClick={() => setJob(null)}>
								{t("略過辨識", "Skip recognition")}
							</Button>
						</div>
					) : (
						<>
							<Button type="submit" leadingIcon={Save} loading={busy}>
								{t("儲存聯絡人", "Save contact")}
							</Button>
							<Button
								variant="secondary"
								leadingIcon={Download}
								disabled={busy}
								onClick={() => void submit(true)}
							>
								{t("匯出 .vcf", "Export .vcf")}
							</Button>
						</>
					)}
				</div>
			</form>
		</div>
	);
}

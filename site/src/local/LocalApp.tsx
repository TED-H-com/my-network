import {
	ArrowLeft,
	ArrowUpFromLine,
	Camera,
	ChevronRight,
	ContactRound,
	Download,
	IdCard,
	ImagePlus,
	Languages,
	Plus,
	Search,
	ShieldCheck,
	UserRoundPlus,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { matchKey } from "../../../src/shared/bilingual.ts";
import type { UiLanguage } from "../../../src/shared/vocab.ts";
import { Button } from "../../../src/web/ui/Button.tsx";
import { Offline } from "../Offline.tsx";
import { ContactCard } from "./ContactCard.tsx";
import {
	blankContact,
	displayName,
	download,
	downloadContacts,
	type LocalContact,
	privateTransfer,
	roleName,
	searchKey,
	type Translate,
} from "./contacts.ts";
import { Editor } from "./Editor.tsx";
import { PhotoInput } from "./Photos.tsx";
import { changeContact, listContacts, makeBackup, readBackup, restoreContacts } from "./storage.ts";
import "./local.css";

interface Props {
	language: UiLanguage;
	onClose: () => void;
	onLanguageChange?: () => void;
}
type Screen =
	| { kind: "list" }
	| { kind: "read"; contact: LocalContact }
	| { kind: "edit"; contact: LocalContact; existing: boolean; image: File | null };
type ListProps = {
	contacts: LocalContact[];
	t: Translate;
	language: UiLanguage;
	onOpen: (p: LocalContact) => void;
	onNew: (self: boolean, file?: File) => void;
	onRestore: () => void;
};
function Backup({
	contacts,
	t,
	language,
	onRestore,
}: Pick<ListProps, "contacts" | "t" | "language" | "onRestore">) {
	const [busy, setBusy] = useState(false);
	const [message, setMessage] = useState("");
	async function exportAll() {
		setMessage("");
		setBusy(true);
		try {
			const data = await makeBackup(contacts);
			download(data, `my-network-web-${new Date().toISOString().slice(0, 10)}.jsonl`);
		} catch {
			setMessage(
				t(
					"無法建立備份，請確認裝置有足夠空間。",
					"Cannot create a backup. Check available storage.",
				),
			);
		} finally {
			setBusy(false);
		}
	}
	async function restore(file: File) {
		setMessage("");
		setBusy(true);
		let valid = false;
		try {
			const data = await readBackup(file);
			valid = true;
			if (
				!confirm(
					t(
						`讀到 ${data.length} 筆聯絡人。要還原嗎？已存在的識別碼會略過。`,
						`Restore ${data.length} contacts? Existing IDs will be skipped.`,
					),
				)
			)
				return;
			const count = await restoreContacts(data);
			onRestore();
			setMessage(
				t(
					`已新增 ${count} 筆，略過 ${data.length - count} 筆。`,
					`Added ${count}, skipped ${data.length - count}.`,
				),
			);
		} catch {
			setMessage(
				valid
					? t("還原失敗，請檢查瀏覽器儲存空間。", "Restore failed. Check browser storage.")
					: t(
							"無法讀取這份備份，請使用網頁版的完整 .jsonl 備份。",
							"Invalid backup. Choose a complete Web .jsonl backup.",
						),
			);
		} finally {
			setBusy(false);
		}
	}
	return (
		<div className="mn-panel mn-backup">
			<h2>
				<ShieldCheck size={20} aria-hidden />
				{t("只存於這個瀏覽器", "Saved in this browser")}
			</h2>
			<p>
				{t(
					"清除網站資料、使用無痕模式或裝置空間不足，可能遺失聯絡人。請定期備份。",
					"Clearing site data, private browsing or low storage can erase contacts. Back up regularly.",
				)}
			</p>
			<div className="mn-toolbar">
				<Button
					size="sm"
					variant="secondary"
					leadingIcon={Download}
					disabled={!contacts.length || busy}
					onClick={() => void exportAll()}
				>
					{t("備份", "Back up")}
				</Button>
				<Button
					size="sm"
					variant="secondary"
					leadingIcon={ArrowUpFromLine}
					disabled={busy}
					onClick={() => document.getElementById("local-restore")?.click()}
				>
					{t("還原", "Restore")}
				</Button>
				<input
					hidden
					type="file"
					id="local-restore"
					accept=".jsonl,application/x-ndjson"
					onChange={(e) => {
						const file = e.target.files?.[0];
						e.target.value = "";
						if (file) void restore(file);
					}}
				/>
			</div>
			{(message || busy) && (
				<p role="status" className="mn-status">
					{busy ? t("處理中…", "Working…") : message}
				</p>
			)}
			<details>
				<summary>{t("資料與匯出方式", "Data and export options")}</summary>
				<p>
					{t(
						"網頁版資料與 .jsonl 備份未加密，包含名片照片和私人備註。此網站同源的網頁可存取本機資料。請妥善保管備份，避免共用裝置。",
						"Browser data and .jsonl backups are unencrypted and include photos and notes. Other pages on this origin can access browser data. Protect backups and avoid shared devices.",
					)}
				</p>
				<p>
					{t(
						"公開匯出時，每個身分一張 .vcf 名片，不含照片與私人備註。",
						"The public .vcf export includes one card per role, without photos or private notes.",
					)}
				</p>
				<Button
					variant="secondary"
					size="sm"
					leadingIcon={Download}
					disabled={!contacts.length}
					onClick={() => downloadContacts(contacts, language)}
				>
					{t("匯出全部 .vcf", "Export all .vcf")}
				</Button>
				<p className="mt-4">
					{t(
						"搬到桌面版或自架版時，請匯入下方的私人 vCard 4.0 檔。每人一筆，包含多重身分與私人備註，不含照片。",
						"To move to Desktop or Server, import the private vCard 4.0 file below. Each person keeps their roles and private notes. Photos are excluded.",
					)}
				</p>
				<Button
					variant="secondary"
					size="sm"
					leadingIcon={Download}
					disabled={!contacts.length || busy}
					onClick={() => {
						if (
							!confirm(
								t(
									"要下載所有聯絡人的私人 .vcf 檔嗎？檔案未加密，包含私人備註，不含照片。請勿分享。",
									"Download all contacts in an unencrypted .vcf with private notes and no photos? Keep this file private.",
								),
							)
						)
							return;
						download(
							new Blob([privateTransfer(contacts, language)], { type: "text/vcard;charset=utf-8" }),
							"my-network-private.vcf",
						);
					}}
				>
					{t("私人匯出至桌面版／自架版", "Private export to Desktop / Server")}
				</Button>
			</details>
			<Offline language={language} />
		</div>
	);
}
function Contacts({ contacts, t, language, onOpen, onNew, onRestore }: ListProps) {
	const [query, setQuery] = useState("");
	const indexed = useMemo(() => contacts.map((p) => ({ p, key: searchKey(p) })), [contacts]);
	const terms = query.split(/\s+/).map(matchKey).filter(Boolean);
	const shown = indexed.filter(({ key }) => terms.every((term) => key.includes(term)));
	const self = contacts.find((p) => p.isSelf);
	return (
		<div className="mn-home">
			<div className="mn-start">
				<div className="mn-scanner">
					<div className="mn-kicker">
						<ShieldCheck size={18} aria-hidden />
						{t("本機辨識 · 照片不上傳", "On-device recognition · No uploads")}
					</div>
					<h1>{t("掃描名片", "Scan a card")}</h1>
					<p>
						{t(
							"拍下名片或選取照片，確認資料後再儲存。",
							"Take a photo or choose an image, then check the details before saving.",
						)}
					</p>
					<div className="mn-toolbar">
						<Button
							leadingIcon={Camera}
							onClick={() => document.getElementById("local-scan-camera")?.click()}
						>
							{t("拍攝名片", "Take photo")}
						</Button>
						<Button
							leadingIcon={ImagePlus}
							onClick={() => document.getElementById("local-scan-photo")?.click()}
						>
							{t("選擇照片", "Choose photo")}
						</Button>
					</div>
					<PhotoInput id="local-scan-camera" camera onSelect={(file) => onNew(false, file)} />
					<PhotoInput id="local-scan-photo" onSelect={(file) => onNew(false, file)} />
				</div>
				<button
					type="button"
					className="mn-panel mn-shortcut"
					onClick={() => (self ? onOpen(self) : onNew(true))}
				>
					<IdCard size={25} aria-hidden />
					<span>{t("我的數位名片", "My digital card")}</span>
					{self ? <ChevronRight size={20} aria-hidden /> : <Plus size={20} aria-hidden />}
				</button>
			</div>
			<div className="mn-panel mn-directory">
				<div className="mn-title">
					<h2>
						{t("聯絡人", "Contacts")} <span>{contacts.length}</span>
					</h2>
					<Button size="sm" leadingIcon={UserRoundPlus} onClick={() => onNew(false)}>
						{t("新增聯絡人", "New contact")}
					</Button>
				</div>
				<div className="mn-search">
					<Search size={19} aria-hidden />
					<input
						value={query}
						type="search"
						aria-label={t("搜尋聯絡人", "Search contacts")}
						autoComplete="off"
						placeholder={t("姓名、組織、電話或備註", "Name, company, phone or notes")}
						onChange={(e) => setQuery(e.target.value)}
					/>
				</div>
				{shown.length > 0 ? (
					<ul>
						{shown.map(({ p }) => (
							<li key={p.id}>
								<button type="button" className="mn-person" onClick={() => onOpen(p)}>
									<span className="mn-initial" aria-hidden>
										{Array.from(displayName(p))[0]?.toUpperCase()}
									</span>
									<span>
										<strong>
											{displayName(p)} {p.isSelf && <small>{t("我", "Me")}</small>}
										</strong>
										<span>
											{p.roles.map(roleName).filter(Boolean).join(" / ") ||
												p.roles[0]?.email ||
												p.roles[0]?.mobile ||
												p.roles[0]?.phone}
										</span>
									</span>
									<ChevronRight size={18} aria-hidden />
								</button>
							</li>
						))}
					</ul>
				) : (
					<div className="mn-empty">
						<ContactRound size={32} aria-hidden />
						<h3>
							{contacts.length
								? t("找不到聯絡人", "No matches")
								: t("建立你的名片夾", "Start your collection")}
						</h3>
						<p>
							{contacts.length
								? t("試試其他關鍵字。", "Try another search.")
								: t(
										"掃描名片、手動新增，或還原網頁版備份。",
										"Scan a card, add a contact by hand or restore a Web backup.",
									)}
						</p>
					</div>
				)}
			</div>
			<Backup {...{ contacts, t, language, onRestore }} />
		</div>
	);
}
export function LocalApp({ language, onClose, onLanguageChange }: Props) {
	const t: Translate = (zh, en) => (language === "zh-TW" ? zh : en);
	const [screen, setScreen] = useState<Screen>({ kind: "list" });
	const [contacts, setContacts] = useState<LocalContact[]>([]);
	const [unavailable, setUnavailable] = useState(false);
	const [error, setError] = useState(false);
	const sequence = useRef(0);
	const reload = useCallback(async () => {
		const id = ++sequence.current;
		try {
			const list = await listContacts();
			if (sequence.current === id) {
				setContacts(list);
				setUnavailable(false);
			}
		} catch {
			if (sequence.current === id) setUnavailable(true);
		}
	}, []);
	useEffect(() => {
		const visible = () => {
			if (document.visibilityState === "visible") void reload();
		};
		void reload();
		document.addEventListener("visibilitychange", visible);
		return () => document.removeEventListener("visibilitychange", visible);
	}, [reload]);
	function show(next: Screen) {
		setError(false);
		setScreen(next);
		window.scrollTo(0, 0);
	}
	function open(p: LocalContact) {
		show({ kind: "read", contact: p });
	}
	function back() {
		show({ kind: "list" });
		void reload();
	}
	function cancel() {
		return (
			screen.kind !== "edit" || confirm(t("捨棄尚未儲存的變更嗎？", "Discard unsaved changes?"))
		);
	}
	async function remove(p: LocalContact) {
		if (
			!confirm(
				t(
					`確定刪除「${displayName(p)}」及其所有身分和名片照片？`,
					`Delete ${displayName(p)}, all roles and photos?`,
				),
			)
		)
			return;
		try {
			await changeContact(p, "delete");
			back();
		} catch {
			setError(true);
		}
	}
	return (
		<div className="mn-web" lang={language}>
			<div className="mn-top">
				<div className="mn-wrap">
					<button
						type="button"
						className="mn-brand"
						onClick={() => {
							if (cancel()) back();
						}}
					>
						<img width={40} height={40} src={`${import.meta.env.BASE_URL}icon.svg`} alt="" />
						{t("我的人脈", "My Network")}
					</button>
					{onLanguageChange && (
						<Button variant="ghost" size="sm" leadingIcon={Languages} onClick={onLanguageChange}>
							{t("English", "繁體中文")}
						</Button>
					)}
					<Button
						variant="ghost"
						size="sm"
						leadingIcon={ArrowLeft}
						onClick={() => {
							if (cancel()) onClose();
						}}
					>
						{t("官網", "Website")}
					</Button>
				</div>
			</div>
			<main className="mn-wrap">
				{unavailable && (
					<p role="alert" className="mn-error">
						{t(
							"無法讀取本機資料。請開放瀏覽器儲存權限。仍可掃描後匯出 .vcf。",
							"Local storage unavailable. Allow browser storage. You can still scan and export .vcf.",
						)}
					</p>
				)}
				{error && (
					<p role="alert" className="mn-error">
						{t("無法刪除，請重新載入後再試。", "Could not delete. Reload and try again.")}
					</p>
				)}
				{screen.kind === "list" && (
					<Contacts
						t={t}
						language={language}
						contacts={contacts}
						onOpen={open}
						onNew={(self, file) =>
							show({
								kind: "edit",
								contact: blankContact(self),
								existing: false,
								image: file ?? null,
							})
						}
						onRestore={reload}
					/>
				)}
				{screen.kind === "read" && (
					<ContactCard
						p={screen.contact}
						t={t}
						language={language}
						onBack={back}
						onEdit={() =>
							show({ kind: "edit", contact: screen.contact, existing: true, image: null })
						}
						onDelete={() => void remove(screen.contact)}
					/>
				)}
				{screen.kind === "edit" && (
					<Editor
						t={t}
						language={language}
						contacts={contacts}
						initial={screen.contact}
						existing={screen.existing}
						image={screen.image}
						onSaved={open}
						onCancel={() => {
							if (cancel()) screen.existing ? open(screen.contact) : back();
						}}
					/>
				)}
			</main>
		</div>
	);
}

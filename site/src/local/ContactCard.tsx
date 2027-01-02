import { ArrowLeft, Download, Pencil, QrCode, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";
import { renderDigitalCard } from "../../../src/server/print/digital-card.ts";
import { renderQrSvg } from "../../../src/shared/cardsvg.ts";
import { splitExtension } from "../../../src/shared/phone.ts";
import type { UiLanguage } from "../../../src/shared/vocab.ts";
import { Button } from "../../../src/web/ui/Button.tsx";
import {
	asPerson,
	displayName,
	download,
	downloadContacts,
	type LocalContact,
	productId,
	roleName,
	type Translate,
	webLink,
} from "./contacts.ts";
import { Photo } from "./Photos.tsx";

interface Props {
	p: LocalContact;
	t: Translate;
	language: UiLanguage;
	onBack: () => void;
	onEdit: () => void;
	onDelete: () => void;
}

function svgImage(svg: string) {
	return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}
function call(value: string) {
	const number = splitExtension(value).number.replace(/[\s().-]/g, "");
	return /^\+?\d+$/.test(number) ? `tel:${number}` : null;
}
export function ContactCard({ p, t, language, onBack, onEdit, onDelete }: Props) {
	const [index, select] = useState(0);
	const [largeQR, setLargeQR] = useState(false);
	const role = p.roles[index];
	const card = useMemo(
		() =>
			role &&
			renderDigitalCard(asPerson(p), role.id, {
				template: "classic",
				script: "both",
				accent: "#1e3a8a",
				size: "90x54",
				language,
				productId,
			}),
		[role, p, language],
	);
	if (!role || !card) return null;
	const contact = [{ ...p, roles: [role] }];
	const rows = [
		[t("手機", "Mobile"), role.mobile, call(role.mobile)],
		[t("電話", "Phone"), role.phone, call(role.phone)],
		[
			t("電子郵件", "Email"),
			role.email,
			/^[^\s@?#]+@[^\s@?#]+$/.test(role.email)
				? `mailto:${encodeURIComponent(role.email).replace("%40", "@")}`
				: null,
		],
		[t("網站", "Website"), role.website, webLink(role.website)],
		[t("地址", "Address"), [role.address, role.addressLatin].filter(Boolean).join("\n"), null],
	] as const;
	return (
		<div className="mn-inner">
			<div className="mn-title">
				<Button variant="ghost" leadingIcon={ArrowLeft} onClick={onBack}>
					{t("聯絡人", "Contacts")}
				</Button>
				<Button variant="secondary" leadingIcon={Pencil} onClick={onEdit}>
					{t("編輯", "Edit")}
				</Button>
			</div>
			<div className="mn-panel">
				{p.isSelf && <div className="mn-kicker">{t("我的數位名片", "My digital card")}</div>}
				<h1>{displayName(p)}</h1>
				{p.roles.length > 1 && (
					<div className="mn-toolbar mn-roles">
						{p.roles.map((r, i) => (
							<Button
								key={r.id}
								aria-pressed={index === i}
								variant={index === i ? "primary" : "secondary"}
								size="sm"
								onClick={() => {
									select(i);
									setLargeQR(false);
								}}
							>
								{roleName(r) || `${t("身分", "Role")} ${i + 1}`}
							</Button>
						))}
					</div>
				)}
				<div className="mn-details" key={role.id}>
					<div>
						<img
							className="mn-digital"
							alt={t("數位名片", "Digital business card")}
							src={svgImage(card.svg)}
						/>
						{card.overflow.length > 0 && (
							<p className="mn-status">
								{t(
									"部分文字未能印在名片上，請用 .vcf 取得完整資料。",
									"Some text does not fit. Use .vcf for full details.",
								)}
							</p>
						)}
						{card.qr !== "full" && (
							<p className="mn-status">
								{card.qr === "none"
									? t("資料太長，無法產生 QR 碼。", "Too much data for a QR code.")
									: t(
											"QR 碼已精簡，請用 .vcf 取得完整資料。",
											"QR details shortened. Use .vcf for full details.",
										)}
							</p>
						)}
						<div className="mn-toolbar">
							{card.qrMatrix && (
								<Button
									aria-expanded={largeQR}
									size="sm"
									leadingIcon={QrCode}
									onClick={() => setLargeQR(!largeQR)}
								>
									{largeQR ? t("收合 QR", "Hide QR") : t("放大 QR", "Show QR")}
								</Button>
							)}
							<Button
								size="sm"
								variant="secondary"
								leadingIcon={Download}
								onClick={() => downloadContacts(contact, language)}
							>
								.vcf
							</Button>
							<Button
								size="sm"
								variant="secondary"
								leadingIcon={Download}
								onClick={() =>
									download(new Blob([card.svg], { type: "image/svg+xml" }), "card.svg")
								}
							>
								SVG
							</Button>
						</div>
						{largeQR && card.qrMatrix && (
							<img
								className="mn-qr"
								alt={t("聯絡人 QR 碼", "Contact QR code")}
								src={svgImage(renderQrSvg(card.qrMatrix, 750))}
							/>
						)}
					</div>
					<div>
						<h2>{roleName(role) || t("聯絡資訊", "Contact details")}</h2>
						<dl>
							{rows.map(
								([label, value, href]) =>
									value && (
										<div key={label}>
											<dt>{label}</dt>
											<dd>
												{href ? (
													<a href={href} rel="noreferrer noopener">
														{value}
													</a>
												) : (
													value
												)}
											</dd>
										</div>
									),
							)}
						</dl>
						{p.note && (
							<details>
								<summary>{t("私人備註", "Private notes")}</summary>
								<p>{p.note}</p>
							</details>
						)}
						{(role.photo || role.back) && (
							<details>
								<summary>{t("名片照片", "Card photo")}</summary>
								{role.photo && <Photo blob={role.photo} alt={t("名片正面", "Front of card")} />}
								{role.back && <Photo blob={role.back} alt={t("名片背面", "Back of card")} />}
							</details>
						)}
					</div>
				</div>
			</div>
			<Button className="mn-delete" variant="ghost" leadingIcon={Trash2} onClick={onDelete}>
				{t("刪除聯絡人", "Delete contact")}
			</Button>
		</div>
	);
}

import { readFile } from "node:fs/promises";
import type { Locator, Page } from "@playwright/test";
import { decodeCodes } from "../../src/server/qr/decode.ts";
import { cardSummarySchema } from "../../src/shared/api.ts";
import { confirmResultSchema } from "../../src/shared/confirm.ts";
import { personDetailSchema } from "../../src/shared/model.ts";
import { draft, draftIdentity, relationship } from "../helpers/drafts.ts";
import { renderTestCard } from "../helpers/images.ts";
import { contact, identity, person } from "../helpers/people.ts";
import { expect, type Installation, test } from "./support/fixtures.ts";
import { expectNoHorizontalOverflow } from "./support/layout.ts";

const button = (root: Page | Locator, name: string) =>
	root.getByRole("button", { name, exact: true });
async function tabTo(page: Page, target: Locator) {
	await expect(target).toBeEnabled();
	for (let n = 0; n < 60; n++) {
		if (await target.evaluate((node) => node === document.activeElement)) return;
		await page.keyboard.press("Tab");
	}
	await expect(target).toBeFocused();
}

async function seed({ api }: Installation, isSelf = false) {
	const edit = person(
		{ local: "試飛員", latin: "Test Pilot" },
		{
			isSelf,
			nickname: "private-alias",
			note: "private-person",
			contacts: [contact("email", "private-personal@example.test")],
			identities: [
				identity({ latin: "Paper Planes" }, [], {
					isPrimary: true,
					note: "private-role",
					contacts: [
						contact("email", "pilot@example.test"),
						contact("email", "private-retired@example.test", { status: "retired" }),
					],
				}),
				identity({ latin: "private-other" }, [], {
					department: { local: "研".repeat(400), latin: "Test" },
				}),
				identity({ local: "大".repeat(400) }, []),
			],
		},
	);
	const response = await api.post("/api/people", { data: { edit, baseUpdatedAt: null } });
	expect(response.ok(), await response.text()).toBeTruthy();
	const saved = personDetailSchema.parse(await response.json());
	const base = `/api/people/${saved.id}/identities/${saved.identities[0]?.id}`;
	const vcf = await (await api.get(`${base}/contact.vcf`)).text();
	expect(vcf).toContain("pilot@example.test");
	expect(vcf).not.toContain("private");
	return { base, vcf, path: isSelf ? "/me" : `/people/${saved.id}` };
}

for (const language of ["en", "zh-TW"] as const) {
	const en = language === "en";
	const digital = en ? "Digital card" : "數位名片";
	const copy = en ? "Copy vCard" : "複製 vCard";
	const share = en ? "Share" : "分享";
	const manual = en ? "Copy the vCard yourself" : "手動複製 vCard";
	const copied = en ? "vCard copied." : "已複製 vCard。";
	const shareContact = en ? "Share this card’s contact details" : "分享這張名片的聯絡資料";
	const shareFailed = en
		? "The file could not be shared. Use Copy vCard or download the .vcf file instead."
		: "無法分享這個檔案。請改用「複製 vCard」或下載 .vcf 檔。";
	const qrName = (format: string) => (en ? `QR code (${format})` : `QR 碼（${format}）`);

	async function openDigitalCard(page: Page, path: string) {
		await page.goto(path);
		await tabTo(page, button(page, digital).first());
		await page.keyboard.press("Enter");
		return page.getByRole("dialog", { name: digital });
	}

	async function openWithClipboard(page: Page, installation: Installation, allowedWrites: number) {
		const { path } = await seed(installation);
		await page.addInitScript(
			({ language, allowedWrites }) => {
				localStorage.setItem("my-network.language", language);
				let writes = 0;
				Object.defineProperty(navigator, "clipboard", {
					value: {
						writeText: async () => {
							if (++writes > allowedWrites) throw new DOMException("Denied", "NotAllowedError");
						},
					},
				});
			},
			{ language, allowedWrites },
		);
		return openDigitalCard(page, path);
	}

	test(`Back returns to the scan after closing sharing in ${language}`, async ({
		installation: { api, url },
		page,
	}) => {
		await page.addInitScript((lang) => localStorage.setItem("my-network.language", lang), language);
		const { card, path, result } = await confirmScan(api, [
			draftIdentity({ latin: "Paper Planes" }, []),
		]);
		await page.goto(path);
		await tabTo(page, page.getByRole("link", { name: shareContact }));
		await page.keyboard.press("Enter");
		await expect(page).toHaveURL(`/people/${result.personId}?share=${card.id}`);
		const dialog = page.getByRole("dialog", { name: digital });
		await expect(dialog).toBeVisible();
		await page.keyboard.press("Escape");
		await expect(page).toHaveURL(`/people/${result.personId}`);
		await expect(dialog).toHaveCount(0);
		await page.goBack();
		expect(page.url()).toBe(`${url}${path}`);
		await expect(
			page.getByRole("heading", { level: 1, name: en ? "Card details" : "名片詳情" }),
		).toBeVisible();
		await expect(page.getByRole("dialog")).toHaveCount(0);
	});

	test(`manual copy returns focus after a click that leaves focus elsewhere in ${language}`, async ({
		installation,
		page,
	}) => {
		const dialog = await openWithClipboard(page, installation, 0);
		const copyButton = button(dialog, copy);
		await expect(copyButton).toBeEnabled();
		await tabTo(
			page,
			dialog.getByRole("link", { name: en ? "Download role vCard" : "下載此身分 vCard" }),
		);
		await copyButton.dispatchEvent("click");
		const fallback = page.getByRole("dialog", { name: manual });
		await expect(fallback.getByRole("textbox")).toBeFocused();
		await page.keyboard.press("Escape");
		await expect(fallback).toHaveCount(0);
		expect(await copyButton.evaluate((node) => node === document.activeElement)).toBe(true);
	});

	test(`a successful share clears the previous failure in ${language}`, async ({
		installation,
		page,
	}) => {
		const { path } = await seed(installation);
		await page.addInitScript((lang) => {
			localStorage.setItem("my-network.language", lang);
			let attempts = 0;
			Object.defineProperties(navigator, {
				canShare: { value: () => true },
				share: {
					value: async () => {
						if (++attempts === 1) throw new DOMException("Blocked", "NotAllowedError");
						sessionStorage.setItem("shared", "yes");
					},
				},
			});
		}, language);
		const dialog = await openDigitalCard(page, path);
		await tabTo(page, button(dialog, share));
		await page.keyboard.press("Enter");
		const alert = dialog.getByRole("alert");
		await expect(alert).toHaveText(shareFailed);
		await page.keyboard.press("Enter");
		expect(await page.evaluate(() => sessionStorage.getItem("shared"))).toBe("yes");
		expect(await alert.allTextContents()).toEqual([]);
	});

	test(`a failed copy clears the previous copied status in ${language}`, async ({
		installation,
		page,
	}) => {
		const dialog = await openWithClipboard(page, installation, 1);
		await tabTo(page, button(dialog, copy));
		await page.keyboard.press("Enter");
		const status = dialog.getByText(copied, { exact: true });
		await expect(status).toBeVisible();
		await page.keyboard.press("Enter");
		const fallback = page.getByRole("dialog", { name: manual });
		await expect(fallback.getByRole("textbox")).toBeFocused();
		await page.keyboard.press("Escape");
		await expect(fallback).toHaveCount(0);
		expect(await status.allTextContents()).toEqual([]);
	});

	test(`keyboard copies, shares and downloads only the public role in ${language}`, async ({
		installation,
		page,
		context,
	}) => {
		const { base, vcf, path } = await seed(installation, !en);
		await context.grantPermissions(["clipboard-read", "clipboard-write"]);
		await page.addInitScript((lang) => {
			localStorage.setItem("my-network.language", lang);
			let offered: File | undefined;
			let count = 0;
			Object.defineProperties(navigator, {
				canShare: {
					value: ({ files }: ShareData) => {
						offered = files?.[0];
						return (
							files?.length === 1 &&
							offered?.type === "text/vcard" &&
							offered.name === "試飛員 Test Pilot.vcf" &&
							offered.size > 0
						);
					},
				},
				share: {
					value: async ({ files }: ShareData) => {
						const file = files?.[0];
						count++;
						sessionStorage.setItem("calls", String(count));
						if (count === 2) throw new DOMException("Canceled", "AbortError");
						if (count === 3) throw new DOMException("Blocked", "NotAllowedError");
						if (file && file === offered && files?.length === 1)
							sessionStorage.setItem("shared", await file.text());
					},
				},
			});
		}, language);
		const dialog = await openDigitalCard(page, path);
		await tabTo(page, button(dialog, copy));
		await page.keyboard.press("Enter");
		await expect(dialog.locator('[aria-live="polite"]').filter({ hasText: copied })).toBeVisible();
		expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(vcf);
		await expectNoHorizontalOverflow(page);
		const calls = () => page.evaluate(() => sessionStorage.getItem("calls"));
		await expect(button(dialog, share)).toBeVisible();
		expect(await calls()).toBeNull();
		await page.keyboard.press("Tab");
		await expect(button(dialog, share)).toBeFocused();
		await page.keyboard.press("Enter");
		await expect.poll(() => page.evaluate(() => sessionStorage.getItem("shared"))).toBe(vcf);
		await page.keyboard.press("Enter");
		await expect.poll(calls).toBe("2");
		await expect(dialog.getByRole("alert")).toHaveCount(0);
		await page.keyboard.press("Enter");
		await expect(dialog.getByRole("alert")).toHaveText(shareFailed);
		for (const format of ["PNG", "SVG"]) {
			const link = dialog.getByRole("link", { name: qrName(format) });
			await tabTo(page, link);
			const href = await link.getAttribute("href");
			expect(href).toContain(`${base}/qr.${format.toLowerCase()}?`);
			const response = await installation.api.get(href ?? "");
			expect(response.headers()["content-type"]).toBe(
				format === "PNG" ? "image/png" : "image/svg+xml",
			);
			const download = page.waitForEvent("download");
			await page.keyboard.press("Enter");
			const bytes = await readFile(await (await download).path());
			expect(await decodeCodes(bytes)).toEqual([{ format: "QRCode", text: vcf }]);
		}
		await page.keyboard.press("Escape");
		await expect(button(page, digital).first()).toBeFocused();
	});

	test(`manual copy, unsupported share, reduced and unavailable QR in ${language}`, async ({
		installation,
		page,
	}) => {
		const { path, vcf } = await seed(installation);
		await page.addInitScript((lang) => {
			localStorage.setItem("my-network.language", lang);
			Object.defineProperties(navigator, {
				clipboard: {
					value:
						lang === "en"
							? undefined
							: {
									writeText: async () => {
										throw new DOMException("Denied", "NotAllowedError");
									},
								},
				},
				canShare: { value: lang === "en" ? undefined : () => false },
				share: {
					value: () => {
						throw new Error("Unsupported");
					},
				},
			});
		}, language);
		await page.goto(path);
		await button(page, digital).first().click();
		const dialog = page.getByRole("dialog", { name: digital });
		await expect(button(dialog, copy)).toBeEnabled();
		await expect(button(dialog, share)).toHaveCount(0);
		await button(dialog, copy).click();
		const fallback = page.getByRole("dialog", { name: manual });
		await expect(fallback).toContainText(
			en
				? "This browser does not allow copying directly. Select the text below and copy it."
				: "這個瀏覽器不允許直接複製。請選取下方文字後複製。",
		);
		const area = fallback.getByRole("textbox");
		await expect(area).toBeFocused();
		await expect(area).toHaveJSProperty("readOnly", true);
		await expect(area).toHaveValue(vcf.replaceAll("\r\n", "\n"));
		expect(
			await area.evaluate(
				(node: HTMLTextAreaElement) =>
					node.selectionStart === 0 && node.selectionEnd === node.value.length,
			),
		).toBe(true);
		await expectNoHorizontalOverflow(page);
		await page.keyboard.press("Escape");
		await expect(button(dialog, copy)).toBeFocused();
		await page.keyboard.press("Escape");
		await button(page, digital).nth(1).click();
		await expect(
			dialog.getByText(
				en
					? "The QR code leaves out department / second script; the .vcf file has every public field."
					: "QR 碼省略了部門 / 第二種文字；.vcf 檔包含所有公開欄位。",
			),
		).toBeVisible();
		await dialog.getByLabel(en ? "Script" : "文字", { exact: true }).selectOption("latin");
		await expect(dialog.getByRole("link", { name: qrName("PNG") })).toHaveAttribute(
			"href",
			/script=latin/,
		);
		await expectNoHorizontalOverflow(page);
		await page.keyboard.press("Escape");
		await button(page, digital).nth(2).click();
		await expect(
			dialog.getByText(
				en
					? "The public details do not fit in a QR code; use the .vcf file instead."
					: "公開資料太多，無法放進 QR 碼；請改用 .vcf 檔。",
			),
		).toBeVisible();
		for (const format of ["PNG", "SVG"])
			await expect(dialog.getByText(qrName(format))).toHaveAttribute("aria-disabled", "true");
		await expect(button(dialog, copy)).toBeEnabled();
		await expectNoHorizontalOverflow(page);
	});

	test(`confirmed scan opens its linked role or a role choice in ${language}`, async ({
		installation: { api },
		page,
	}) => {
		await page.addInitScript((lang) => localStorage.setItem("my-network.language", lang), language);
		const roles = [draftIdentity({ latin: "Paper Planes" }, [])];
		if (en) roles.push(draftIdentity({ latin: "Kite Lab" }, []));
		const { card, path, result } = await confirmScan(api, roles);
		await page.goto(path);
		const link = page.getByRole("link", { name: shareContact });
		await expect(link).toHaveAttribute("href", `/people/${result.personId}?share=${card.id}`);
		await link.press("Enter");
		if (en) {
			const picker = page.getByRole("dialog", { name: "Choose a role to share" });
			await expect(picker.getByRole("button", { name: /Paper Planes/ })).toBeVisible();
			await picker.getByRole("button", { name: /Kite Lab/ }).press("Enter");
		}
		const dialog = page.getByRole("dialog", { name: digital });
		await expect(dialog.getByRole("img")).toHaveAttribute(
			"src",
			new RegExp(`/identities/${result.identityIds[en ? 1 : 0]}/card.svg`),
		);
		await expect(button(dialog, copy)).toBeEnabled();
		await expectNoHorizontalOverflow(page);
		await page.keyboard.press("Escape");
		await expect(page).toHaveURL(`/people/${result.personId}`);
		expect((await api.post(`/api${path}/archive`)).ok()).toBeTruthy();
		await page.goto(path);
		await expect(page.getByRole("link", { name: /Test Pilot/ })).toBeVisible();
		await expect(link).toHaveCount(0);
	});
}

async function confirmScan(api: Installation["api"], roles: ReturnType<typeof draftIdentity>[]) {
	const upload = await api.post("/api/cards", {
		multipart: {
			front: {
				name: "front.jpg",
				mimeType: "image/jpeg",
				buffer: await renderTestCard({ lines: ["Test Pilot"] }),
			},
		},
	});
	const card = cardSummarySchema.parse(await upload.json());
	const path = `/cards/${card.id}`;
	const confirmed = await api.post(`/api${path}/confirm`, {
		data: {
			draft: draft({ latin: "Test Pilot" }, roles),
			personId: null,
			baseUpdatedAt: null,
			isSelf: false,
			faceIds: [],
			relationship: relationship(),
		},
	});
	expect(confirmed.ok(), await confirmed.text()).toBeTruthy();
	const result = confirmResultSchema.parse(await confirmed.json());
	return { card, path, result };
}

test("sharing stays idle until opened and waits for both the public file and the QR check", async ({
	page,
	installation,
}) => {
	const { path, base } = await seed(installation);
	let release!: () => void;
	const responses = new Promise<void>((resolve) => {
		release = resolve;
	});
	const reads: string[] = [];
	await page.route(`**${base}/**`, async (route) => {
		const request = route.request();
		if (request.method() === "HEAD" || request.url().endsWith("contact.vcf")) {
			reads.push(request.method());
			await responses;
		}
		await route.continue();
	});
	await page.goto(path);
	const open = button(page, "數位名片").first();
	await expect(open).toBeVisible();
	expect(reads).toEqual([]);
	await open.click();
	const dialog = page.getByRole("dialog");
	try {
		await expect.poll(() => reads.slice().sort()).toEqual(["GET", "HEAD"]);
		await expect(button(dialog, "複製 vCard")).toBeDisabled();
		await expect(dialog.getByText("QR 碼（PNG）")).toHaveAttribute("aria-disabled", "true");
		await expect(dialog.getByText("QR 碼（SVG）")).toHaveAttribute("aria-disabled", "true");
	} finally {
		release();
	}
	await expect(button(dialog, "複製 vCard")).toBeEnabled();
	await expect(dialog.getByRole("link", { name: "QR 碼（SVG）" })).toBeVisible();
});

test("a confirmed name without a role offers guidance and no personal download", async ({
	page,
	installation: { api },
}) => {
	const { path } = await confirmScan(api, []);
	await page.goto(path);
	await page.getByRole("link", { name: "分享這張名片的聯絡資料" }).click();
	const picker = page.getByRole("dialog", { name: "選擇要分享的身分" });
	await expect(picker.getByText("新增身分即可製作數位名片。")).toBeVisible();
	await expect(picker.getByRole("link")).toHaveCount(0);
});

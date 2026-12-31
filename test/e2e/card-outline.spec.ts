import type { Locator } from "@playwright/test";
import { cardDetailSchema } from "../../src/shared/api.ts";
import { emptyDraft } from "../../src/shared/extraction.ts";
import { fullFrameQuad } from "../../src/shared/geometry.ts";
import { renderTestCard } from "../helpers/images.ts";
import { expect, test } from "./support/fixtures.ts";
import { expectNoHorizontalOverflow } from "./support/layout.ts";

async function target(button: Locator) {
	await expect(button).toBeEnabled();
	const box = await button.boundingBox();
	expect(box?.width).toBeGreaterThanOrEqual(44);
	expect(box?.height).toBeGreaterThanOrEqual(44);
}

for (const language of ["en", "zh-TW"] as const) {
	test(`keyboard reset, undo and enhanced crop in ${language}`, async ({ page, installation }) => {
		const en = language === "en";
		await page.addInitScript((lang) => localStorage.setItem("my-network.language", lang), language);
		const { api } = installation;
		const result = await api.post("/api/cards", {
			multipart: {
				front: {
					name: "ink.jpg",
					mimeType: "image/jpeg",
					buffer: await renderTestCard({ lines: ["Paper Test"] }),
				},
				draft: JSON.stringify(emptyDraft()),
			},
		});
		const { id } = await result.json();
		const path = `/api/cards/${id}`;
		const front = `${path}/sides/front`;
		const previous = { quad: fullFrameQuad(610, 410), rotation: 90 };
		expect((await api.post(`${front}/adjust`, { data: previous })).status()).toBe(200);
		const detail = async () => cardDetailSchema.parse(await (await api.get(path)).json());
		await expect.poll(async () => (await detail()).processStatus).toBe("ready");
		const crop = `/api/blobs/${(await detail()).images[0]?.croppedSha}`;
		const requests: string[] = [];
		page.on("request", (request) => requests.push(new URL(request.url()).pathname));
		await page.goto(`/cards/${id}`);
		const button = (name: string) => page.getByRole("button", { name, exact: true });
		const open = button(en ? "Adjust outline" : "調整外框");
		const reset = button(en ? "Reset outline" : "重設外框");
		const undo = button(en ? "Undo the last outline change" : "復原上一次外框調整");
		const enhance = en ? "Enhanced view" : "加強顯示";
		const enlarge = button(en ? "Enlarge image" : "放大檢視");
		await expect(enlarge.locator("img")).toHaveAttribute("src", crop);
		await expect(button(enhance)).toHaveAttribute("aria-pressed", "false");
		await expectNoHorizontalOverflow(page);
		await expect(open).toBeEnabled();
		await open.press("Enter");
		const editor = page.getByRole("dialog", { name: en ? "Adjust outline" : "調整外框" });
		const polygon = editor.locator("polygon");
		await expect(polygon).toHaveAttribute("points", "0,0 610,0 610,410 0,410");
		await target(reset);
		await target(undo);
		await expectNoHorizontalOverflow(page);
		const corner = button(en ? "Corner 1" : "角點 1");
		await corner.press("Enter");
		await expect(corner).toHaveAttribute("aria-pressed", "true");
		await reset.press("Enter");
		const confirm = page.getByRole("dialog", { name: en ? "Reset outline" : "重設外框" });
		await expect(confirm).toContainText(
			en ? "whole original photo with no rotation" : "整張原始照片，不旋轉",
		);
		await expectNoHorizontalOverflow(page);
		await page.keyboard.press("Escape");
		await expect(reset).toBeFocused();
		expect(requests).not.toContain(`${front}/adjust`);
		await page.keyboard.press("Enter");
		const saved = page.waitForResponse((r) => r.url().endsWith(`${front}/adjust`));
		await confirm
			.getByRole("button", { name: en ? "Confirm" : "確認", exact: true })
			.press("Enter");
		const response = await saved;
		expect(response.request().postDataJSON()).toEqual({
			quad: fullFrameQuad(900, 540),
			rotation: 0,
		});
		const change = cardDetailSchema.parse(await response.json()).images[0]?.undoAdjustmentId;
		expect(change).toBeTruthy();
		await expect(reset).toBeFocused();
		await expect(corner).toHaveAttribute("aria-pressed", "false");
		await expect(polygon).toHaveAttribute("points", "0,0 900,0 900,540 0,540");
		await expect(
			editor.getByText(en ? "0° clockwise" : "順時針 0°", { exact: true }),
		).toBeVisible();
		await page.keyboard.press("Tab");
		await expect(undo).toBeFocused();
		// A failed request keeps the editor intact and the undo control usable.
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		await page.route(
			`**${front}/undo-adjust?*`,
			async (route) => {
				await gate;
				await route.fulfill({
					status: 409,
					json: {
						error: {
							code: "conflict",
							message: "Picture changed",
							details: { reason: "picture_changed" },
						},
					},
				});
			},
			{ times: 1 },
		);
		const refused = page.waitForResponse((r) => r.url().includes(`${front}/undo-adjust`));
		await page.keyboard.press("Enter");
		try {
			await expect(undo).toBeDisabled();
			await expect(reset).toBeDisabled();
		} finally {
			release();
		}
		expect((await refused).status()).toBe(409);
		await expect(undo).toBeEnabled();
		await expect(undo).toBeFocused();
		expect(await editor.innerText()).toContain(en ? "The card picture changed" : "名片圖片已變更");
		await expect(polygon).toHaveAttribute("points", "0,0 900,0 900,540 0,540");
		const restored = page.waitForResponse((r) => r.url().includes(`${front}/undo-adjust`));
		await page.keyboard.press("Enter");
		const undone = await restored;
		expect(new URL(undone.url()).searchParams.get("change")).toBe(change);
		expect(cardDetailSchema.parse(await undone.json()).images[0]).toMatchObject(previous);
		await expect(undo).toHaveCount(0);
		await expect(editor.getByRole("heading")).toBeFocused();
		await expect(polygon).toHaveAttribute("points", "0,0 610,0 610,410 0,410");
		await expect(editor).toContainText(en ? "90° clockwise" : "順時針 90°");
		await page.keyboard.press("Escape");
		await expect(open).toBeFocused();
		await expect.poll(async () => (await detail()).processStatus).toBe("ready");
		await expect(enlarge.locator("img")).toHaveAttribute("src", crop);
		await enlarge.press("Enter");
		const viewer = page.getByRole("dialog");
		const toggle = viewer.getByRole("button", { name: enhance });
		await target(toggle);
		await expect(viewer.locator("img")).toHaveAttribute("src", crop);
		expect(requests).not.toContain(`${front}/enhanced`);
		await toggle.press("Space");
		await expect(toggle).toHaveAttribute("aria-pressed", "true");
		await expect(viewer.locator("img")).toHaveAttribute(
			"src",
			`${front}/enhanced?crop=${crop.split("/").at(-1)}`,
		);
		await viewer.locator("img").evaluate((img: HTMLImageElement) => img.decode());
		await expectNoHorizontalOverflow(page);
		await page.keyboard.press("Space");
		await expect(toggle).toHaveAttribute("aria-pressed", "false");
		await expect(viewer.locator("img")).toHaveAttribute("src", crop);
		await page.keyboard.press("Escape");
		await target(button(enhance));
		await button(enhance).press("Enter");
		await expect(enlarge.locator("img")).toHaveAttribute("src", /\/enhanced\?/);
		// The image view shows exactly the picture chosen: the original, then the plain crop.
		const view = page.getByRole("group", { name: en ? "Image view" : "檢視模式" });
		const cropped = view.getByRole("radio", { name: en ? "Cropped" : "裁切", exact: true });
		const original = view.getByRole("radio", { name: en ? "Original" : "原始照片", exact: true });
		const photo = `/api/blobs/${(await detail()).images[0]?.originalSha}`;
		await cropped.press("ArrowRight");
		await expect(original).toBeChecked();
		await expect(button(enhance)).toHaveAttribute("aria-pressed", "false");
		await expect(enlarge.locator("img")).toHaveAttribute("src", photo);
		// Enhanced view from the original switches back to the crop.
		await button(enhance).press("Enter");
		await expect(button(enhance)).toHaveAttribute("aria-pressed", "true");
		await expect(cropped).toBeChecked();
		await expect(enlarge.locator("img")).toHaveAttribute("src", /\/enhanced\?/);
		await cropped.press("ArrowRight");
		await expect(original).toBeChecked();
		await page.keyboard.press("ArrowLeft");
		await expect(cropped).toBeChecked();
		await expect(button(enhance)).toHaveAttribute("aria-pressed", "false");
		await expect(enlarge.locator("img")).toHaveAttribute("src", crop);
		await page.reload();
		await expect(button(enhance)).toHaveAttribute("aria-pressed", "false");
		await expect(enlarge.locator("img")).toHaveAttribute("src", crop);
		await page.route(`**${front}/enhanced?*`, (route) => route.fulfill({ status: 404 }));
		await button(enhance).press("Enter");
		await expect(
			page
				.getByText(
					en
						? "Enhanced view is unavailable. Showing the stored crop."
						: "無法加強顯示，已切回裁切圖。",
					{ exact: true },
				)
				.first(),
		).toBeVisible();
		await expect(button(enhance)).toHaveAttribute("aria-pressed", "false");
		await expect(enlarge.locator("img")).toHaveAttribute("src", crop);
		// When only the original is available, the viewer cannot request an enhancement.
		await page.route(`**${path}`, async (route) => {
			const card = await detail();
			await route.fulfill({
				json: { ...card, images: card.images.map((image) => ({ ...image, croppedSha: null })) },
			});
		});
		await page.reload();
		await expect(button(enhance)).toBeDisabled();
		await expect(enlarge.locator("img")).toHaveAttribute(
			"src",
			`/api/blobs/${(await detail()).images[0]?.originalSha}`,
		);
		expect(installation.mock.control.requests).toHaveLength(0);
	});
}

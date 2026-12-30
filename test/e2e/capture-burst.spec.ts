import type { Page } from "@playwright/test";
import sharp from "sharp";
import { sha256Hex } from "../../src/server/blobs/store.ts";
import { normalizePhoto } from "../../src/server/imaging/normalize.ts";
import { cardDetailSchema, cardListSchema } from "../../src/shared/api.ts";
import { emptyRelationship } from "../../src/shared/confirm.ts";
import { localDate } from "../../src/shared/ids.ts";
import { renderTestCard } from "../helpers/images.ts";
import { setUiLanguage } from "./support/a11y.ts";
import { failUploadWrite, selectBatch } from "./support/capture.ts";
import { expect, type Installation, PASSPHRASE, test } from "./support/fixtures.ts";
import { expectNoHorizontalOverflow } from "./support/layout.ts";

test.use({
	launchOptions: { args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] },
});

declare global {
	interface Window {
		burstTracks: MediaStreamTrack[];
		burstRequest: MediaStreamConstraints | undefined;
		releaseBurst: () => void;
	}
}

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const heading = (page: Page, name: string) => page.getByRole("heading", { name, exact: true });
const shutter = (page: Page) => button(page, "拍下這張");
const done = (page: Page) => button(page, "完成");
const cardsLink = (page: Page) => page.locator('a[href="/cards"]:visible').first();
const added = (page: Page, n: number) => page.getByText(`已加入 ${n} 張`, { exact: true });
const waiting = (page: Page, n: number) =>
	page.getByRole("link", { name: `${n} 張名片等待上傳`, exact: true });
const queue = (page: Page) => page.getByRole("list", { name: "上傳佇列", exact: true });
const occasion = "測試交流會";
const receivedDate = "2026-01-03";
const carried = (page: Page) =>
	page.getByText(`沿用上一張名片的資料：${occasion} · ${receivedDate}`, { exact: true });

async function cards({ api }: Installation) {
	return cardListSchema.parse(await (await api.get("/api/cards")).json()).items;
}

async function setup(page: Page) {
	await page.goto("/capture");
	await button(page, "連續拍攝").click();
	await expect(heading(page, "連續拍攝")).toBeFocused();
	await expect(page.locator("video")).toBeHidden();
}

async function setMeeting(page: Page) {
	await page.getByLabel("場合", { exact: true }).fill(occasion);
	await page.getByLabel("收到日期", { exact: true }).fill(receivedDate);
}

async function start(page: Page, label = "開啟相機") {
	await button(page, label).click();
	// The button just pressed is gone; the next key goes to the shutter.
	await expect(shutter(page)).toBeFocused();
	await expect(heading(page, "連續拍攝")).toBeVisible();
	const video = page.getByLabel("相機預覽", { exact: true });
	return video.evaluate((v: HTMLVideoElement) => {
		window.burstTracks = (v.srcObject as MediaStream).getTracks();
		return { width: v.videoWidth, height: v.videoHeight };
	});
}

async function stopped(page: Page) {
	await expect
		.poll(() => page.evaluate(() => window.burstTracks.map((track) => track.readyState)))
		.toEqual(["ended"]);
}

async function off(page: Page, n: number) {
	await stopped(page);
	await expect(heading(page, "相機已關閉")).toBeVisible();
	await expect(page.locator("video")).toHaveJSProperty("srcObject", null);
	await expect(page.locator("video")).toBeHidden();
	await expect(added(page, n)).toBeVisible();
	await expect(shutter(page)).toHaveCount(0);
	await expect(button(page, "重新開啟相機")).toBeEnabled();
	await expect(done(page)).toBeEnabled();
}

async function shoot(page: Page, n: number) {
	await shutter(page).click();
	await expect(added(page, n)).toBeVisible();
}

// The phone navigation is a fixed bar; an element behind it still counts as in the viewport.
async function fits(page: Page, n: number) {
	await expectNoHorizontalOverflow(page);
	const bar = page.locator("nav").filter({ visible: true }).last();
	const fixed = await bar.evaluate((nav) => getComputedStyle(nav).position === "fixed");
	const limit = fixed ? (await bar.boundingBox())?.y : undefined;
	for (const element of [page.locator("video"), added(page, n), shutter(page), done(page)]) {
		await expect(element).toBeInViewport({ ratio: 1 });
		const box = await element.boundingBox();
		if (limit !== undefined) expect((box?.y ?? 0) + (box?.height ?? 0)).toBeLessThanOrEqual(limit);
	}
}

test("three JPEG fronts reach the server in shot order with the shared meeting", async ({
	page,
	installation,
}) => {
	await setup(page);
	await expect(
		page.getByText("每張照片都會傳送至 gemini，每張計費辨識一次。", { exact: true }),
	).toBeVisible();
	await setMeeting(page);
	const size = await start(page);
	// The synthetic camera delivers the size the mode asks for.
	expect(size).toEqual({ width: 3840, height: 2160 });
	await expect(page.getByText(`${occasion} · ${receivedDate}`, { exact: true })).toBeVisible();
	await expect(page.getByLabel("場合", { exact: true })).toHaveCount(0);
	// The server re-encodes every original. Inspect the actual files entering
	// IndexedDB too, then compare the normalized images in server order.
	const shots = await page.evaluateHandle(() => {
		const files: File[] = [];
		const put = IDBObjectStore.prototype.put;
		IDBObjectStore.prototype.put = function (...args) {
			if (this.name === "uploads") files.push(args[0].front);
			return put.apply(this, args);
		};
		return files;
	});
	for (let n = 1; n <= 3; n++) await shoot(page, n);
	await expect.poll(() => cards(installation)).toHaveLength(3);
	const originals = await shots.evaluate(async (files) =>
		Promise.all(
			files.map(async (file) => ({
				name: file.name,
				type: file.type,
				bytes: Array.from(new Uint8Array(await file.arrayBuffer())),
			})),
		),
	);
	expect(originals).toHaveLength(3);
	const rows = (await cards(installation)).reverse();
	for (const [i, shot] of originals.entries()) {
		expect(shot.name).toBe(`shot-${i + 1}.jpg`);
		expect(shot.type).toBe("image/jpeg");
		const bytes = Buffer.from(shot.bytes);
		expect(await sharp(bytes).metadata()).toMatchObject({ format: "jpeg", ...size });
		const card = cardDetailSchema.parse(
			await (await installation.api.get(`/api/cards/${rows[i]?.id}`)).json(),
		);
		expect(card.images).toMatchObject([
			{ side: "front", ...size, originalSha: sha256Hex((await normalizePhoto(bytes)).bytes) },
		]);
		expect(card.photos).toEqual([]);
		expect(card.relationship).toEqual({ ...emptyRelationship(), occasion, receivedDate });
	}
});

// Keep a request in the transaction until the test releases the commit.
async function holdWrite(page: Page) {
	await page.evaluate(() => {
		const put = IDBObjectStore.prototype.put;
		IDBObjectStore.prototype.put = function (...args) {
			const result = put.apply(this, args);
			if (this.name === "uploads") {
				IDBObjectStore.prototype.put = put;
				let released = false;
				window.releaseBurst = () => {
					released = true;
				};
				const deadline = performance.now() + 15000;
				const keepOpen = () => {
					if (!released && performance.now() < deadline) this.count().onsuccess = keepOpen;
				};
				keepOpen();
			}
			return result;
		};
	});
}

test("a held write blocks a second shot and navigation until commit", async ({
	page,
	context,
	installation: _installation,
}) => {
	await setup(page);
	await start(page);
	await context.setOffline(true);
	await holdWrite(page);
	await shutter(page).click();
	await page.waitForFunction(() => "releaseBurst" in window);
	await expect(shutter(page)).toHaveAttribute("aria-busy", "true");
	await expect(shutter(page)).toBeDisabled();
	await expect(done(page)).toBeDisabled();
	await shutter(page).evaluate((button: HTMLButtonElement) => button.click());
	await cardsLink(page).click();
	await expect(page).toHaveURL("/capture");
	await expect(page.getByRole("dialog")).toHaveCount(0);
	await expect(added(page, 0)).toBeVisible();
	// The refused click still moved the owner's focus to that link.
	const moved = await page.evaluateHandle(() => document.activeElement);
	expect(await moved.evaluate((element) => element?.getAttribute("href"))).toBe("/cards");
	await page.evaluate(() => window.releaseBurst());
	await expect(added(page, 1)).toBeVisible();
	await expect(shutter(page)).toBeEnabled();
	await expect(queue(page).getByRole("listitem")).toHaveText(["shot-1.jpg · 等待上傳"]);
	// The finished write leaves focus where the owner moved it.
	expect(await moved.evaluate((element) => element === document.activeElement)).toBe(true);
});

test("two offline shots wait in the browser and upload on reconnect", async ({
	page,
	context,
	installation,
}) => {
	await setup(page);
	await start(page);
	await context.setOffline(true);
	await shoot(page, 1);
	await shoot(page, 2);
	await expect(queue(page).getByRole("listitem")).toHaveText([
		"shot-1.jpg · 等待上傳",
		"shot-2.jpg · 等待上傳",
	]);
	await fits(page, 2);
	expect(await cards(installation)).toHaveLength(0);
	await queue(page).focus();
	await context.setOffline(false);
	await expect.poll(() => cards(installation)).toHaveLength(2);
	await expect(queue(page)).toHaveCount(0);
	// The list that held focus is gone; focus returns to the mode, not to the page title.
	await expect(heading(page, "連續拍攝")).toBeFocused();
});

test("199 waiting leave room for one shot and refusal clears when there is space", async ({
	page,
	context,
	installation: _installation,
}) => {
	await page.goto("/capture");
	await expect(button(page, "連續拍攝")).toBeVisible();
	await context.setOffline(true);
	await selectBatch(page, 199);
	await button(page, "新增 199 張名片").click();
	await button(page, "繼續新增下一張").click();
	await button(page, "連續拍攝").click();
	await start(page);
	await shoot(page, 1);
	await expect(waiting(page, 200)).toBeVisible();
	await shutter(page).click();
	await expect(page.getByRole("alert")).toHaveText(
		"已有 200 張名片等待上傳，這個瀏覽器最多可保留 200 張。恢復連線後會繼續上傳。這張照片未加入上傳佇列。",
	);
	await expect(added(page, 1)).toBeVisible();
	await expect(waiting(page, 200)).toBeVisible();
	await fits(page, 1);
	await context.setOffline(false);
	await expect(waiting(page, 200)).toHaveCount(0);
	await context.setOffline(true);
	await shoot(page, 2);
	await expect(page.getByRole("alert")).toHaveCount(0);
});

for (const failure of ["aborted write", "null JPEG"] as const) {
	test(`${failure} drops the failed shot and keeps the camera on`, async ({
		page,
		context,
		installation: _installation,
	}) => {
		await setup(page);
		await start(page);
		await context.setOffline(true);
		if (failure === "aborted write") await failUploadWrite(page, 1);
		else
			await page.evaluate(() => {
				const encode = HTMLCanvasElement.prototype.toBlob;
				HTMLCanvasElement.prototype.toBlob = (callback) => {
					HTMLCanvasElement.prototype.toBlob = encode;
					callback(null);
				};
			});
		await shutter(page).click();
		await expect(page.getByRole("alert")).toHaveText("無法儲存至這台裝置這張照片未加入上傳佇列。");
		await expect(added(page, 0)).toBeVisible();
		await expect(page.locator("img")).toHaveCount(0);
		await expect(shutter(page)).toBeEnabled();
		await shoot(page, 1);
		await expect(page.getByRole("alert")).toHaveCount(0);
		await expect(queue(page).getByRole("listitem")).toHaveText(["shot-1.jpg · 等待上傳"]);
		await expect(page.locator("main img").filter({ visible: true })).toHaveCount(2);
	});
}

test("Done after two shots focuses the result and carries the meeting to the next card", async ({
	page,
	installation: _installation,
}) => {
	await setup(page);
	await setMeeting(page);
	await start(page);
	await shoot(page, 1);
	await shoot(page, 2);
	await done(page).click();
	await stopped(page);
	const result = heading(page, "已加入 2 張名片");
	await expect(result).toBeFocused();
	await expect(result).toHaveAttribute("aria-live", "polite");
	await button(page, "繼續新增下一張").click();
	await expect(heading(page, "名片正面")).toBeFocused();
	await expect(carried(page)).toBeVisible();
	await button(page, "連續拍攝").click();
	await expect(page.getByLabel("場合", { exact: true })).toHaveValue(occasion);
	await expect(page.getByLabel("收到日期", { exact: true })).toHaveValue(receivedDate);
	await expect(button(page, "清除場合和收到日期")).toHaveCount(0);
});

test("Done while the camera is off focuses the result", async ({
	page,
	installation: _installation,
}) => {
	await setup(page);
	await start(page);
	await shoot(page, 1);
	await hideAndShow(page);
	await off(page, 1);
	await done(page).click();
	await expect(heading(page, "已加入 1 張名片")).toBeFocused();
});

test("Done without a shot returns directly to the front", async ({
	page,
	installation: _installation,
}) => {
	await setup(page);
	await start(page);
	await done(page).click();
	await stopped(page);
	await expect(heading(page, "名片正面")).toBeFocused();
	await expect(button(page, "繼續新增下一張")).toHaveCount(0);
});

test("leaving for Cards stops every track without a leave question", async ({
	page,
	installation: _installation,
}) => {
	await setup(page);
	await start(page);
	await shoot(page, 1);
	await cardsLink(page).click();
	await expect(page).toHaveURL("/cards");
	await stopped(page);
});

// Chromium's own count of the listeners on the document, not a wrapper in the page.
async function visibilityListeners(page: Page) {
	const session = await page.context().newCDPSession(page);
	const { result } = await session.send("Runtime.evaluate", { expression: "document" });
	const { listeners } = await session.send("DOMDebugger.getEventListeners", {
		objectId: result.objectId ?? "",
	});
	await session.detach();
	return listeners.filter((listener) => listener.type === "visibilitychange").length;
}

test("returning to the front removes the mode's page-visibility listener", async ({
	page,
	installation: _installation,
}) => {
	await page.goto("/capture");
	await expect(button(page, "連續拍攝")).toBeVisible();
	const before = await visibilityListeners(page);
	await button(page, "連續拍攝").click();
	await expect(heading(page, "連續拍攝")).toBeFocused();
	expect(await visibilityListeners(page)).toBe(before + 1);
	await button(page, "回到名片正面").click();
	await expect(heading(page, "名片正面")).toBeFocused();
	expect(await visibilityListeners(page)).toBe(before);
});

async function hide(page: Page) {
	await page.evaluate(() => {
		Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
		document.dispatchEvent(new Event("visibilitychange"));
	});
}

async function show(page: Page) {
	await page.evaluate(() => {
		Reflect.deleteProperty(document, "visibilityState");
		document.dispatchEvent(new Event("visibilitychange"));
	});
}

async function hideAndShow(page: Page) {
	await hide(page);
	await show(page);
}

test("hiding the page stops the camera and a restart continues the count", async ({
	page,
	installation: _installation,
}) => {
	await setup(page);
	await start(page);
	await shoot(page, 1);
	await hide(page);
	// The camera stops while the page is hidden, not when it comes back.
	await stopped(page);
	await show(page);
	await off(page, 1);
	await start(page, "重新開啟相機");
	await shoot(page, 2);
});

test("an ended track turns the camera off", async ({ page, installation: _installation }) => {
	await setup(page);
	await start(page);
	await page.evaluate(() => window.burstTracks[0]?.dispatchEvent(new Event("ended")));
	await off(page, 0);
});

test("session expiry stops the stream and keeps the count through sign-in", async ({
	page,
	context,
	installation: _installation,
}) => {
	await setup(page);
	await start(page);
	await context.clearCookies();
	await shutter(page).click();
	await expect(heading(page, "登入")).toBeVisible();
	await stopped(page);
	await page.getByRole("main").locator("input[type=password]").fill(PASSPHRASE);
	await button(page, "登入").click();
	await off(page, 1);
	await start(page, "重新開啟相機");
	await shoot(page, 2);
});

const permission = "瀏覽器尚未允許這個網站使用相機。請到瀏覽器的網站設定允許使用相機。";
const unavailable = "無法開啟相機。可能找不到相機，或有其他程式正在使用相機。";

for (const name of ["NotAllowedError", "SecurityError", "NotReadableError"]) {
	test(`${name} explains the camera failure and allows a retry`, async ({
		page,
		installation: _installation,
	}) => {
		await page.addInitScript((name) => {
			const devices = navigator.mediaDevices;
			const original = devices.getUserMedia.bind(devices);
			devices.getUserMedia = async () => {
				devices.getUserMedia = original;
				throw new DOMException("", name);
			};
		}, name);
		await setup(page);
		await button(page, "開啟相機").click();
		await expect(page.getByRole("alert")).toHaveText(
			name === "NotReadableError" ? unavailable : permission,
		);
		await expect(button(page, "開啟相機")).toBeEnabled();
		await start(page);
		await expect(page.getByRole("alert")).toHaveCount(0);
	});
}

async function holdPlayback(page: Page, rejects: boolean) {
	await page.evaluate((rejects) => {
		const play = HTMLMediaElement.prototype.play;
		HTMLMediaElement.prototype.play = async function () {
			HTMLMediaElement.prototype.play = play;
			await play.call(this);
			window.burstTracks = (this.srcObject as MediaStream).getTracks();
			await new Promise<void>((resolve) => {
				window.releaseBurst = resolve;
			});
			if (rejects) throw new DOMException("", "NotReadableError");
		};
	}, rejects);
	await button(page, "開啟相機").click();
	await page.waitForFunction(() => "releaseBurst" in window);
}

test("the shutter waits for playback and a failed play stops the stream", async ({
	page,
	installation: _installation,
}) => {
	await setup(page);
	await holdPlayback(page, true);
	await expect(shutter(page)).toHaveCount(0);
	await page.evaluate(() => window.releaseBurst());
	await expect(page.getByRole("alert")).toHaveText(unavailable);
	await stopped(page);
	await start(page);
});

test("a late playback success cannot turn the camera back on after hiding", async ({
	page,
	installation: _installation,
}) => {
	await setup(page);
	await holdPlayback(page, false);
	await hideAndShow(page);
	await off(page, 0);
	await page.evaluate(() => window.releaseBurst());
	await off(page, 0);
});

test("a late playback failure cannot stop a new stream", async ({
	page,
	installation: _installation,
}) => {
	await setup(page);
	await holdPlayback(page, true);
	await hideAndShow(page);
	await off(page, 0);
	await start(page, "重新開啟相機");
	await page.evaluate(() => window.releaseBurst());
	await shoot(page, 1);
	await expect(page.getByRole("alert")).toHaveCount(0);
});

test("a late permission answer is stopped after returning to the front", async ({
	page,
	installation: _installation,
}) => {
	await page.addInitScript(() => {
		const devices = navigator.mediaDevices;
		const original = devices.getUserMedia.bind(devices);
		devices.getUserMedia = async (constraints) => {
			const stream = await original(constraints);
			window.burstTracks = stream.getTracks();
			window.burstRequest = constraints;
			await new Promise<void>((resolve) => {
				window.releaseBurst = resolve;
			});
			return stream;
		};
	});
	await setup(page);
	await button(page, "開啟相機").click();
	await page.waitForFunction(() => "releaseBurst" in window);
	await expect(button(page, "開啟相機")).toHaveAttribute("aria-busy", "true");
	// The details checked at the click cannot change while the browser asks.
	await expect(page.getByLabel("場合", { exact: true })).toBeDisabled();
	await expect(page.getByLabel("收到日期", { exact: true })).toBeDisabled();
	expect(await page.evaluate(() => window.burstRequest)).toEqual({
		audio: false,
		video: {
			facingMode: { ideal: "environment" },
			width: { ideal: 3840 },
			height: { ideal: 2160 },
		},
	});
	await button(page, "回到名片正面").click();
	await page.evaluate(() => window.releaseBurst());
	await stopped(page);
	await expect(heading(page, "名片正面")).toBeFocused();
	await expect(page.locator("video")).toHaveCount(0);
});

test("without mediaDevices the address hint replaces the button and single capture works", async ({
	page,
	installation,
}) => {
	await page.addInitScript(() => {
		Object.defineProperty(navigator, "mediaDevices", { value: undefined });
	});
	await page.goto("/capture");
	await expect(
		page.getByText(
			"這個網址無法連續拍攝，因為瀏覽器只允許透過 HTTPS 或 localhost 開啟的網頁使用相機。",
			{ exact: true },
		),
	).toBeVisible();
	await expect(button(page, "連續拍攝")).toHaveCount(0);
	await page
		.locator("input[capture]")
		.setInputFiles({ name: "front.jpg", mimeType: "image/jpeg", buffer: await renderTestCard() });
	for (const action of ["下一步", "略過", "略過", "儲存"]) await button(page, action).click();
	await expect(heading(page, "已將名片上傳至伺服器")).toBeVisible();
	expect(await cards(installation)).toHaveLength(1);
});

test("Enter keeps focus on the shutter and all controls fit together", async ({
	page,
	context,
	installation: _installation,
}) => {
	await setup(page);
	await start(page);
	await fits(page, 0);
	// Offline the queue above the preview grows with every shot and pushes the controls down.
	await context.setOffline(true);
	for (const n of [1, 2, 3, 4, 5]) {
		await page.keyboard.press("Enter");
		await expect(added(page, n)).toBeVisible();
		await expect(added(page, n)).toHaveAttribute("aria-live", "polite");
		await expect(shutter(page)).toBeFocused();
		await fits(page, n);
	}
});

test("a portrait camera shows the preview and every control on one screen", async ({
	page,
	installation: _installation,
}) => {
	// Chromium's fake device is landscape; a phone held upright delivers frames like these.
	await page.addInitScript(() => {
		navigator.mediaDevices.getUserMedia = async () => {
			const canvas = document.createElement("canvas");
			canvas.width = 2160;
			canvas.height = 3840;
			const context = canvas.getContext("2d");
			if (!context) throw new DOMException("", "NotReadableError");
			const paint = () => context.fillRect(0, 0, canvas.width, canvas.height);
			paint();
			setInterval(paint, 100);
			return canvas.captureStream(10);
		};
	});
	await setup(page);
	expect(await start(page)).toEqual({ width: 2160, height: 3840 });
	await fits(page, 0);
	expect(await page.evaluate(() => window.scrollY)).toBe(0);
});

async function drop(page: Page, front: Buffer) {
	await page.evaluate((data) => {
		const transfer = new DataTransfer();
		transfer.items.add(
			new File([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))], "front.jpg", {
				type: "image/jpeg",
			}),
		);
		document.body.dispatchEvent(
			new DragEvent("drop", { dataTransfer: transfer, bubbles: true, cancelable: true }),
		);
	}, front.toString("base64"));
}

test("a drop stops the camera and starts a card that carries the shots' meeting", async ({
	page,
	context,
	installation: _installation,
}) => {
	await setup(page);
	await setMeeting(page);
	await start(page);
	await context.setOffline(true);
	await shoot(page, 1);
	const front = await renderTestCard();
	await drop(page, front);
	await stopped(page);
	await expect(heading(page, "名片正面")).toBeVisible();
	const preview = page.getByRole("img", { name: "名片正面", exact: true });
	await expect(preview).toBeVisible();
	await preview.evaluate((img: HTMLImageElement) => img.decode());
	const { width, height } = await sharp(front).metadata();
	await expect(preview).toHaveJSProperty("naturalWidth", width);
	await expect(preview).toHaveJSProperty("naturalHeight", height);
	await expect(queue(page).getByRole("listitem")).toHaveText(["shot-1.jpg · 等待上傳"]);
	// Queued shots are a finished flow, so the next card carries their meeting.
	await expect(carried(page)).toBeVisible();
});

test("a drop before the first shot leaves a cleared meeting cleared", async ({
	page,
	context,
	installation: _installation,
}) => {
	await setup(page);
	await setMeeting(page);
	await start(page);
	await context.setOffline(true);
	await shoot(page, 1);
	await done(page).click();
	await button(page, "繼續新增下一張").click();
	await expect(carried(page)).toBeVisible();
	await button(page, "清除場合和收到日期").click();
	await button(page, "連續拍攝").click();
	await expect(page.getByLabel("場合", { exact: true })).toHaveValue("");
	await expect(page.getByLabel("收到日期", { exact: true })).toHaveValue("");
	await start(page);
	await drop(page, await renderTestCard());
	await stopped(page);
	await expect(page.getByRole("img", { name: "名片正面", exact: true })).toBeVisible();
	await expect(carried(page)).toHaveCount(0);
});

test("setup starts with today and an empty occasion and refuses an invalid date", async ({
	page,
	installation,
}) => {
	await page.addInitScript(() => {
		const devices = navigator.mediaDevices;
		const original = devices.getUserMedia.bind(devices);
		devices.getUserMedia = (constraints) => {
			Object.assign(window, { requestedCamera: true });
			return original(constraints);
		};
	});
	await setup(page);
	const date = page.getByLabel("收到日期", { exact: true });
	await expect(date).toHaveValue(localDate("Asia/Taipei"));
	await expect(page.getByLabel("場合", { exact: true })).toHaveValue("");
	await expect(button(page, "開啟相機")).toBeEnabled();
	// Native date controls clear impossible calendar dates. A five-digit year
	// survives the control but is outside the relationship schema.
	await date.evaluate((input) => {
		Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
			input,
			"10000-01-01",
		);
		input.dispatchEvent(new Event("input", { bubbles: true }));
	});
	await expect(page.getByText("請輸入有效日期", { exact: true })).toBeVisible();
	await expect(button(page, "開啟相機")).toBeDisabled();
	expect(await page.evaluate(() => "requestedCamera" in window)).toBe(false);
	expect(installation.mock.control.requests).toHaveLength(0);
});

test.describe("without a provider", () => {
	test.use({
		serverEnv: {
			MYNETWORK_AI_PROVIDER: "",
			MYNETWORK_AI_MODEL: "",
			MYNETWORK_AI_API_KEY: "",
			MYNETWORK_AI_BASE_URL: "",
		},
	});
	test("English setup shows the billing fallback only while settings are unknown", async ({
		page,
		installation,
	}) => {
		await setUiLanguage(page, "en");
		let release!: () => void;
		const settings = new Promise<void>((resolve) => {
			release = resolve;
		});
		await page.route("**/api/settings", async (route) => {
			await settings;
			await route.continue();
		});
		await page.goto("/capture");
		await button(page, "Shoot several cards").click();
		const fallback = page.getByText("If AI is configured, each card will use one billed call.", {
			exact: true,
		});
		await expect(fallback).toBeVisible();
		release();
		await expect(fallback).toHaveCount(0);
		await expect(page.locator("main p:visible")).toHaveText([
			"Each shot goes straight into the upload queue and becomes a card with only a front.",
			"Both fields are optional and apply to every shot.",
		]);
		await button(page, "Start camera").click();
		await button(page, "Take this card").click();
		await expect(page.getByText("Added · 1", { exact: true })).toBeVisible();
		await expect.poll(() => cards(installation)).toHaveLength(1);
		expect(installation.mock.control.requests).toHaveLength(0);
	});
});

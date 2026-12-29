import type { Page } from "@playwright/test";
import sharp from "sharp";

export async function selectBatch(page: Page, count: number, prefix = "file") {
	const data = await sharp({ create: { width: 160, height: 90, channels: 3, background: "white" } })
		.jpeg()
		.toBuffer();
	await page.locator("input[multiple]").evaluate(
		(input, { data, count, prefix }) => {
			const files = new DataTransfer();
			const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
			for (let i = 1; i <= count; i++)
				files.items.add(new File([bytes], `${prefix}-${i}.jpg`, { type: "image/jpeg" }));
			(input as HTMLInputElement).files = files.files;
			input.dispatchEvent(new Event("change", { bubbles: true }));
		},
		{ data: data.toString("base64"), count, prefix },
	);
}

export async function failUploadWrite(page: Page, attempt: number) {
	await page.evaluate((attempt) => {
		const put = IDBObjectStore.prototype.put;
		let writes = 0;
		IDBObjectStore.prototype.put = function (...args) {
			const result = put.apply(this, args);
			if (this.name === "uploads" && ++writes === attempt) {
				this.transaction.abort();
				IDBObjectStore.prototype.put = put;
			}
			return result;
		};
	}, attempt);
}

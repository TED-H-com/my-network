import { cardDetailSchema, cardSummarySchema } from "../../src/shared/api.ts";
import { renderTestCard } from "../helpers/images.ts";
import { expect, test } from "./support/fixtures.ts";

test.use({ serverEnv: { MYNETWORK_FACE_MODELS: "off" } });
test("on-device OCR offers printed fields for review without contacting third parties", async ({
	installation,
	page,
}) => {
	const { api } = installation;
	const upload = await api.post("/api/cards", {
		multipart: {
			front: {
				name: "card.jpg",
				mimeType: "image/jpeg",
				buffer: await renderTestCard({ lines: ["Jamie Chen", "Cloud Labs", "jamie@example.org"] }),
			},
		},
	});
	const { id } = cardSummarySchema.parse(await upload.json());
	await expect
		.poll(
			async () =>
				cardDetailSchema.parse(await (await api.get(`/api/cards/${id}`)).json()).processStatus,
		)
		.toBe("ready");
	const requests: string[] = [];
	page.on("request", (r) => {
		if (!r.url().startsWith(installation.url) && r.url().startsWith("http")) requests.push(r.url());
	});
	await page.goto(`/cards/${id}`);
	await page.getByRole("button", { name: /本機文字辨識/ }).click();
	await expect(page.locator("details").filter({ hasText: "查看本機辨識原文" })).toContainText(
		/Jamie Chen/i,
		{ timeout: 30000 },
	);
	await expect(page.getByRole("checkbox", { name: /jamie@example.org/i })).toBeVisible();
	expect(requests).toEqual([]);
});

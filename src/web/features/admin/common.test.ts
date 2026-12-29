import { expect, it, vi } from "vitest";
import { translate } from "../../i18n/index.tsx";
import { signOutDescription } from "./common.tsx";

const unsent = vi.hoisted(() => ({ count: 0 }));
vi.mock(import("../../data/uploads.ts"), async (original) => ({
	...(await original()),
	unsentCount: async () => unsent.count,
}));

it("adds the cards still waiting to upload to the sign-out prompt as a sentence of its own", async () => {
	const zh = (key: Parameters<typeof translate>[1], params?: Parameters<typeof translate>[2]) =>
		translate("zh-TW", key, params);
	const en = (key: Parameters<typeof translate>[1], params?: Parameters<typeof translate>[2]) =>
		translate("en", key, params);
	unsent.count = 0;
	expect(await signOutDescription(zh, zh("admin.signout"))).toBe(
		"在這部裝置上結束登入，下次使用需重新登入。",
	);
	unsent.count = 2;
	expect(await signOutDescription(zh, zh("admin.signout"))).toBe(
		"在這部裝置上結束登入，下次使用需重新登入。尚有 2 張名片未上傳，會保留在這部裝置上，直到下次登入並完成上傳。",
	);
	expect(await signOutDescription(en, en("admin.signout"))).toBe(
		`${en("admin.signout")} ${en("admin.unsent", { count: 2 })}`,
	);
});

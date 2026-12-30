import { expect, it } from "vitest";
import type { LineView } from "../../../shared/line.ts";
import {
	disconnectDrops,
	lineConnected,
	lineDraft,
	lineDrops,
	lineEdit,
	lineInput,
} from "./lineForm.ts";
import { editSettings, reconcileSettings } from "./logic.ts";

const view: LineView = {
	version: "233fdf32-5158-4558-bbe2-778a30da842b",
	enabled: true,
	channelId: "123",
	hasSecret: true,
	webhook: { enabled: true, linked: true },
	liff: { enabled: false, linked: true, loginChannelId: "456", liffId: "456-Abcd1234" },
	bot: { displayName: "Example Cards", basicId: "@example" },
	richMenuId: "menu",
	unfinishedMenuId: null,
	richMenuTarget: "browser",
	richMenuLanguage: "en",
	richMenuCreatedAt: "2026-01-01T00:00:00Z",
	webhookUrl: null,
	liffEndpointUrl: null,
	urlReason: "public_url_unset",
};
const draft = lineDraft(view);
it("flattens only editable fields and never reads a secret", () => {
	expect(draft).toEqual({
		enabled: true,
		channelId: "123",
		secret: "",
		webhook: true,
		liff: false,
		loginChannelId: "456",
		liffId: "456-Abcd1234",
	});
	// Each switch is read from its own place.
	expect(lineDraft({ ...view, enabled: false })).toMatchObject({ enabled: false, webhook: true });
});
it("keeps the version and sends null for an empty or whitespace-only secret", () => {
	expect(lineInput(view, draft)).toEqual({
		base: { version: view.version },
		enabled: true,
		channelId: "123",
		channelSecret: null,
		webhook: { enabled: true },
		liff: { enabled: false, loginChannelId: "456", liffId: "456-Abcd1234" },
	});
	expect(lineInput(view, { ...draft, secret: "   " }).channelSecret).toBeNull();
	expect(
		lineInput({ ...view, version: null }, { ...draft, secret: " replacement " }),
	).toMatchObject({ channelSecret: "replacement", base: { version: null } });
});
it("pins the visible channel for a typed secret and releases it on clearing", () => {
	const { patch, pin } = lineEdit(draft, { secret: "new" });
	const edited = editSettings({}, draft, patch, pin);
	const live = { ...draft, channelId: "987" };
	expect(reconcileSettings(live, edited).value.channelId).toBe("123");
	const cleared = lineEdit({ ...draft, ...patch }, { secret: "" });
	expect(editSettings(edited, draft, cleared.patch, cleared.pin)).toEqual({});
});
it("lists only existing losses, once, for channel and login changes", () => {
	const changed = { ...draft, channelId: "" };
	expect(lineDrops(view, changed)).toEqual(["secret", "receiver", "login", "profile", "menu"]);
	expect(lineDrops(view, { ...changed, secret: "new", liffId: "" })).toEqual([
		"receiver",
		"login",
		"profile",
		"menu",
	]);
	expect(lineDrops(view, { ...changed, secret: " " })).toContain("secret");
	const empty = {
		...view,
		hasSecret: false,
		bot: null,
		richMenuId: null,
		webhook: { ...view.webhook, linked: false },
		liff: { ...view.liff, linked: false },
	};
	expect(lineDrops(empty, changed)).toEqual([]);
	expect(lineDrops({ ...empty, unfinishedMenuId: "unfinished" }, changed)).toEqual(["menu"]);
	expect(lineDrops({ ...view, unfinishedMenuId: "unfinished" }, changed)).toEqual([
		"secret",
		"receiver",
		"login",
		"profile",
		"menu",
	]);
	for (const patch of [
		{ loginChannelId: "" },
		{ liffId: "" },
		{ loginChannelId: "", liffId: "" },
	]) {
		expect(lineDrops(view, { ...draft, ...patch })).toEqual(["login"]);
		expect(lineDrops(empty, { ...draft, ...patch })).toEqual([]);
	}
	expect(
		lineDrops(view, { ...draft, enabled: false, webhook: false, liff: true, secret: "new" }),
	).toEqual([]);
});

const ids = {
	...view,
	enabled: false,
	hasSecret: false,
	webhook: { enabled: false, linked: false },
	liff: { ...view.liff, linked: false },
	bot: null,
	richMenuId: null,
	richMenuTarget: null,
	richMenuLanguage: null,
	richMenuCreatedAt: null,
};
const cases = [
	["nothing", { channelId: "", liff: { ...ids.liff, loginChannelId: "", liffId: "" } }, false, []],
	["IDs alone", {}, false, []],
	["LINE enabled", { enabled: true }, true, []],
	["LIFF enabled", { liff: { ...ids.liff, enabled: true } }, true, []],
	["secret", { hasSecret: true }, true, ["secret"]],
	["photos", { webhook: { ...ids.webhook, linked: true } }, true, ["receiver"]],
	["sign-in", { liff: view.liff }, true, ["login"]],
	["profile", { bot: view.bot }, true, ["profile"]],
	["menu", { richMenuId: "saved" }, true, ["menu"]],
	["unfinished menu", { unfinishedMenuId: "pending" }, true, ["menu"]],
	[
		"all",
		{ ...view, liff: { ...view.liff, enabled: true }, unfinishedMenuId: "pending" },
		true,
		["secret", "receiver", "login", "profile", "menu"],
	],
] as const;
it.each(cases)(
	"offers disconnect and names only stored losses for %s",
	(_, patch, connected, drops) => {
		const current = { ...ids, ...patch };
		expect(lineConnected(current)).toBe(connected);
		expect(disconnectDrops(current)).toEqual(drops);
	},
);

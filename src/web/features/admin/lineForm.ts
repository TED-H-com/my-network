import type { LineInput, LineView } from "../../../shared/line.ts";

export function lineDraft(view: LineView) {
	return {
		enabled: view.enabled,
		channelId: view.channelId,
		secret: "",
		webhook: view.webhook.enabled,
		liff: view.liff.enabled,
		loginChannelId: view.liff.loginChannelId,
		liffId: view.liff.liffId,
	};
}
type Draft = ReturnType<typeof lineDraft>;

export function lineEdit(value: Draft, patch: Partial<Draft>) {
	const { channelId, secret } = { ...value, ...patch };
	const pin: (keyof Draft)[] = secret ? ["channelId"] : [];
	return { patch: { ...patch, channelId }, pin };
}

export function lineInput(view: LineView, draft: Draft): LineInput {
	return {
		base: { version: view.version },
		enabled: draft.enabled,
		channelId: draft.channelId,
		channelSecret: draft.secret.trim() || null,
		webhook: { enabled: draft.webhook },
		liff: { enabled: draft.liff, loginChannelId: draft.loginChannelId, liffId: draft.liffId },
	};
}

export type Drop = "secret" | "receiver" | "login" | "profile" | "menu";

export function disconnectDrops(view: LineView): Drop[] {
	const drops: Drop[] = [];
	if (view.hasSecret) drops.push("secret");
	if (view.webhook.linked) drops.push("receiver");
	if (view.liff.linked) drops.push("login");
	if (view.bot) drops.push("profile");
	if (view.richMenuId || view.unfinishedMenuId) drops.push("menu");
	return drops;
}

export function lineConnected(view: LineView): boolean {
	// The server requires a channel ID and secret for webhook.enabled, so hasSecret covers it.
	return view.enabled || view.liff.enabled || disconnectDrops(view).length > 0;
}

export function lineDrops(view: LineView, draft: Draft) {
	const channel = view.channelId !== draft.channelId;
	const login =
		view.liff.loginChannelId !== draft.loginChannelId || view.liff.liffId !== draft.liffId;
	return disconnectDrops(view).filter((item) => {
		if (item === "login") return channel || login;
		if (item === "secret") return channel && !draft.secret.trim();
		return channel;
	});
}

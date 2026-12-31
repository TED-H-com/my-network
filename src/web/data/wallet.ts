import {
	type WalletDecision,
	type WalletPreview,
	walletPageSchema,
	walletPreviewSchema,
	walletStatusSchema,
} from "../../shared/wallet.ts";
import { type Upload, upload } from "./admin.ts";
import {
	ApiError,
	jsonBody,
	parseReply,
	request,
	requestNoContent,
	requestResponse,
} from "./client.ts";

const root = "/api/import/wallet";
const preview = `${root}/preview`;
type Reference = Pick<WalletPreview, "token" | "digest">;
function path({ token, digest }: Reference, suffix = "") {
	return `${root}/${encodeURIComponent(token)}${suffix}?digest=${encodeURIComponent(digest)}`;
}
// Each of these reasons belongs to one status, so the reason alone tells them apart.
function refused(error: unknown, reason: string) {
	return error instanceof ApiError && error.reason === reason;
}
export const missingPreview = (error: unknown) => refused(error, "wallet_missing");
export const importRunning = (error: unknown) => refused(error, "wallet_applying");
export const wallet = {
	current: (signal: AbortSignal) => request(preview, walletPreviewSchema.nullable(), { signal }),
	async upload(input: Upload, query: string) {
		const { status, body } = await upload(input, query ? `${preview}?${query}` : preview, "file");
		return parseReply(status, () => walletPreviewSchema.parse(body));
	},
	rows: (file: Reference, cursor: string, onlyUndecided: boolean) =>
		request(
			`${path(file, "/rows")}&cursor=${encodeURIComponent(cursor)}${onlyUndecided ? "&only=undecided" : ""}`,
			walletPageSchema,
		),
	async picture(file: Reference, position: number, signal: AbortSignal) {
		const reply = await requestResponse(path(file, `/rows/${position}/picture`), { signal });
		return reply.blob();
	},
	status: (file: Reference, signal?: AbortSignal) =>
		request(path(file, "/apply"), walletStatusSchema, signal ? { signal } : {}),
	start: (file: Reference, rest: "suggested" | "skip", decisions: WalletDecision[]) =>
		request(path(file, "/apply"), walletStatusSchema, jsonBody("POST", { rest, decisions })),
	stop: (file: Reference) =>
		request(path(file, "/apply"), walletStatusSchema, { method: "DELETE" }),
	remove: (file: Reference) => requestNoContent(path(file), { method: "DELETE" }),
};

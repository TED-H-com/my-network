import { z } from "zod";
import * as api from "../../shared/api.ts";
import { HTTP_STATUS } from "../../shared/errors.ts";
import { personDetailSchema } from "../../shared/model.ts";
import {
	type ScheduledReplacement,
	scheduledInput,
	scheduledStatus,
} from "../../shared/scheduled-backups.ts";
import {
	ApiError,
	cardOverflow,
	errorFromResponse,
	jsonBody,
	parseReply,
	queryString,
	request,
	requestNoContent,
	requestResponse,
	sessionGeneration,
} from "./client.ts";
import { sessionApi } from "./session.ts";

const post = { method: "POST" };
const remove = { method: "DELETE" };
const calibration = "/api/settings/face-models/calibration";
const feed = "/api/settings/calendar-feed";

const schedule = "/api/settings/scheduled-backups";
export const scheduledUrl = (name: string) => `/api/backup/scheduled/${encodeURIComponent(name)}`;

export const admin = {
	scheduled: () => request(schedule, scheduledStatus),
	saveSchedule: (input: z.infer<typeof scheduledInput>) =>
		request(schedule, scheduledStatus, jsonBody("PUT", scheduledInput.parse(input))),
	runSchedule: (replace: ScheduledReplacement) =>
		request(`${schedule}/run`, scheduledStatus, jsonBody("POST", { replace })),
	removeScheduled: (name: string) => requestNoContent(scheduledUrl(name), remove),
	usage: () => request("/api/settings/ai/usage", api.aiUsageSchema),
	limits: (input: api.AiLimitsInput) =>
		request(
			"/api/settings/ai/limits",
			api.aiLimitsSchema,
			jsonBody("PUT", api.aiLimitsInputSchema.parse(input)),
		),
	settings: () => request("/api/settings", api.settingsSchema),
	releaseCheck: () => request("/api/settings/release-check", api.releaseCheckSchema, post),
	preferences: (input: z.infer<typeof api.preferencesPutSchema>) =>
		request(
			"/api/settings/preferences",
			api.preferencesSchema,
			jsonBody("PUT", api.preferencesPutSchema.parse(input)),
		),
	ai: (input: z.infer<typeof api.aiSettingsPutSchema>) =>
		request(
			"/api/settings/ai",
			api.aiSettingsViewSchema,
			jsonBody("PUT", api.aiSettingsPutSchema.parse(input)),
		),
	check: () => request("/api/settings/ai/check", api.aiCheckResultSchema, post),
	listAiModels: (input: Pick<api.AiSettingsInput, "provider" | "baseUrl" | "apiKey">) =>
		request(
			"/api/settings/ai/models",
			api.aiModelsResultSchema,
			jsonBody("POST", api.aiModelsInputSchema.parse(input)),
		),
	followupWording: (input: z.infer<typeof api.followupWordingPutSchema>) =>
		request(
			"/api/settings/followup-wording",
			api.followupWordingSchema,
			jsonBody("PUT", api.followupWordingPutSchema.parse(input)),
		),
	face: (input: z.infer<typeof api.faceSettingsPutSchema>) =>
		request(
			"/api/settings/face",
			api.faceSettingsSchema,
			jsonBody("PUT", api.faceSettingsPutSchema.parse(input)),
		),
	models: () => request("/api/settings/face-models", api.faceStatusSchema),
	measureFaces: () => request(calibration, api.calibrationJobSchema, post),
	calibration: (id: string) =>
		request(`${calibration}/${encodeURIComponent(id)}`, api.calibrationJobSchema),
	cancelCalibration: (id: string) =>
		request(`${calibration}/${encodeURIComponent(id)}`, api.calibrationJobSchema, remove),
	unmatchedFaces: () =>
		request("/api/settings/face-models/unmatched", api.unmatchedFaceSchema.array()),
	removeUnmatchedFace: (faceId: string) =>
		requestNoContent(`/api/faces/${faceId}/unmatched`, remove),
	install: () => request("/api/settings/face-models/install", api.faceStatusSchema, post),
	storage: ({ signal }: { signal: AbortSignal }) =>
		request("/api/settings/storage", api.storageInfoSchema, { signal }),
	dashboard: () => request("/api/dashboard", api.dashboardSchema),
	feed: () => request(feed, api.calendarFeedStatusSchema),
	createFeed: () => request(feed, api.calendarFeedCreatedSchema, post),
	disableFeed: () => requestNoContent(feed, remove),
	tokens: () => request("/api/tokens", api.apiTokenListSchema),
	createToken: (input: api.ApiTokenCreate) =>
		request(
			"/api/tokens",
			api.apiTokenCreatedSchema,
			jsonBody("POST", api.apiTokenCreateSchema.parse(input)),
		),
	revoke: (id: string) =>
		request(`/api/tokens/${encodeURIComponent(id)}/revoke`, api.apiTokenSchema, post),
	deleteToken: (id: string) => requestNoContent(`/api/tokens/${encodeURIComponent(id)}`, remove),
	logout: sessionApi.logout,
	sessions: () => request("/api/sessions", api.deviceSessionListSchema),
	end: (id: string) => requestNoContent(`/api/sessions/${encodeURIComponent(id)}`, remove),
	endOthers: () =>
		request("/api/sessions/revoke-others", z.object({ ended: z.int().nonnegative() }), post),
	change: (input: api.PassphraseChange) =>
		requestNoContent("/api/passphrase", jsonBody("POST", api.passphraseChangeSchema.parse(input))),
	people: (q: string, cursor?: string) =>
		request(`/api/people${queryString({ q, cursor, limit: 12 })}`, api.personListSchema),
	person: (id: string) => request(`/api/people/${encodeURIComponent(id)}`, personDetailSchema),
	self: () => request("/api/self", api.selfSchema),
	cards: (personId: string, cursor?: string) =>
		request(`/api/cards${queryString({ personId, cursor, limit: 24 })}`, api.cardListSchema),
};

export type ContactFormat = "v3" | "v4" | "csv" | "google" | "json";
export function exportUrl(
	format: ContactFormat,
	selection: Partial<api.ExportQuery>,
	photos: boolean,
) {
	const { ids, ...filters } = api.exportQuerySchema.parse(selection);
	// Explicit ids override all search fields on the server.
	const params = api.peopleQueryParams(filters);
	params.delete("cursor");
	params.delete("limit");
	if (ids) params.set("ids", ids.join(","));
	const vcard = format === "v3" || format === "v4";
	if (vcard) {
		params.set("version", format === "v3" ? "3.0" : "4.0");
		params.set("photos", photos ? "1" : "0");
	}
	const filename = vcard
		? "contacts.vcf"
		: format === "google"
			? "google.csv"
			: `contacts.${format}`;
	return `/api/export/${filename}${params.size ? `?${params}` : ""}`;
}

export async function preflightBackup(photos: boolean) {
	const response = await requestResponse(`/api/backup/preflight${queryString({ photos })}`);
	if (response.status !== 204)
		throw new ApiError("unexpected_reply", "Expected backup preflight status 204", response.status);
	return backupUrl(photos);
}

export function backupUrl(photos: boolean) {
	return `/api/backup${queryString({ photos })}`;
}

export function scanUrl(options: api.ScanSheetQuery) {
	return `/api/print/scan-sheet.pdf${queryString(api.scanSheetQuerySchema.parse(options))}`;
}

// Digital cards have a total count, independent of the per-scan copy limit.
export const digitalSheetSchema = api.scanSheetQuerySchema
	.pick({ paper: true, cropMarks: true })
	.extend({ count: z.int().positive() });
export type SheetOptions = z.infer<typeof digitalSheetSchema>;
export function digitalUrl(
	personId: string,
	identityId: string,
	card: api.CardSvgQuery,
	sheet?: SheetOptions,
) {
	const path = `/api/people/${encodeURIComponent(personId)}/identities/${encodeURIComponent(identityId)}`;
	const query = api.cardSvgQuerySchema.parse(card);
	return `${path}/${sheet ? "card-sheet.pdf" : "card.svg"}${queryString({ ...query, ...(sheet && digitalSheetSchema.parse(sheet)) })}`;
}

export async function cardPreview(url: string, signal: AbortSignal) {
	const response = await requestResponse(url, { signal });
	const overflow = cardOverflow(response);
	return { image: await response.blob(), overflow };
}

type Encoding = api.ImportPreview["encoding"];
function contactForm(file: File, encoding?: Encoding) {
	const input = api.importPreviewRequestSchema.parse({ file, encoding });
	const form = new FormData();
	form.set("file", input.file);
	if (input.encoding) form.set("encoding", input.encoding);
	return form;
}
export function previewImport(file: File, encoding?: Encoding) {
	return request("/api/import/preview", api.importPreviewSchema, {
		...post,
		body: contactForm(file, encoding),
	});
}
export function applyImport(
	file: File,
	preview: api.ImportPreview,
	decisions: api.ImportDecision[],
) {
	const input = api.importApplyRequestSchema.parse({
		file,
		encoding: preview.encoding,
		fileSha256: preview.fileSha256,
		decisions,
	});
	const body = contactForm(input.file, input.encoding);
	body.set("fileSha256", input.fileSha256);
	body.set("decisions", JSON.stringify(input.decisions));
	return request("/api/import/apply", api.importReportSchema, { ...post, body });
}

// A server predating upload IDs returns just the manifest.
const manifest = api.backupManifestSchema.extend({ picturesIncluded: z.boolean().optional() });
const report = api.restoreReportSchema.extend({ picturesIncluded: z.boolean().optional() });
export type Inspection =
	| {
			manifest: z.infer<typeof manifest>;
			uploadId: string;
			expiresAt: string;
			upgradeTo?: string | undefined;
	  }
	| { manifest: z.infer<typeof manifest>; uploadId: null; expiresAt: null; upgradeTo?: undefined };
export type Report = z.infer<typeof report>;
export interface Upload {
	file: File;
	signal: AbortSignal;
	progress: (percent: number) => void;
}
export function upload(
	{ file, signal, progress }: Upload,
	path: string,
	field: string,
): Promise<{ status: number; body: unknown }> {
	return new Promise((resolve, reject) => {
		signal.throwIfAborted();
		const generation = sessionGeneration();
		const xhr = new XMLHttpRequest();
		xhr.open("POST", path);
		xhr.responseType = "json";
		xhr.upload.onprogress = (e) => {
			if (e.lengthComputable && e.total) progress(Math.floor((e.loaded * 100) / e.total));
		};
		xhr.onload = () => {
			if (xhr.status >= 200 && xhr.status < 300)
				resolve({ status: xhr.status, body: xhr.response });
			else reject(errorFromResponse(xhr.status, xhr.response, undefined, generation));
		};
		xhr.onerror = () => reject(new ApiError("network", "Network error", 0));
		xhr.onabort = () => reject(signal.reason);
		const abort = () => xhr.abort();
		signal.addEventListener("abort", abort, { once: true });
		xhr.onloadend = () => signal.removeEventListener("abort", abort);
		const body = new FormData();
		body.set(field, file);
		xhr.send(body);
	});
}

export async function inspectBackup(input: Upload): Promise<Inspection> {
	const { status, body } = await upload(input, "/api/backup/inspect", "backup");
	const inspection = api.backupInspectionSchema.safeParse(body);
	if (!inspection.success)
		return {
			manifest: parseReply(status, () => manifest.parse(body)),
			uploadId: null,
			expiresAt: null,
		};
	const { uploadId, expiresAt, upgradeTo, ...details } = inspection.data;
	return { manifest: details, uploadId, expiresAt, upgradeTo };
}
export async function restoreBackup(input: Upload, inspection: Inspection): Promise<Report> {
	const path = "/api/backup/restore";
	if (inspection.uploadId === null) {
		const { status, body } = await upload(input, path, "backup");
		return parseReply(status, () => report.parse(body));
	}
	return request(path, report, {
		...jsonBody("POST", { uploadId: inspection.uploadId }),
		signal: input.signal,
	});
}

export async function refreshImportLinks(links: api.ImportedPerson[]) {
	const current: api.ImportedPerson[] = [];
	for (let i = 0; i < links.length; i += api.IMPORT_LINK_LIMIT) {
		const batch = links.slice(i, i + api.IMPORT_LINK_LIMIT);
		current.push(
			...(await request("/api/import/report", api.importLinksSchema, jsonBody("POST", batch))),
		);
	}
	return current;
}

const googleImport = "/api/google/import";
export function readGooglePreview() {
	return request(`${googleImport}/preview`, api.googleImportPreviewSchema);
}

export async function runGoogleImport(input?: api.GoogleImportApply, onQueued?: () => void) {
	const { id } = await request(
		`${googleImport}/${input ? "apply" : "preview"}`,
		z.object({ id: z.string() }),
		input ? jsonBody("POST", input) : post,
	);
	onQueued?.();
	for (;;) {
		await new Promise((resolve) => setTimeout(resolve, 750));
		const job = await request(
			`${googleImport}/jobs/${encodeURIComponent(id)}`,
			api.googleImportJobSchema,
		);
		if (job.status === "failed") {
			const code = job.error ?? "internal";
			throw new ApiError(code, "Google import failed", HTTP_STATUS[code], { reason: job.reason });
		}
		if (job.status === "done") return job;
	}
}

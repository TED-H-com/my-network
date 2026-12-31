import type { ComparisonItem, ReadingComparison, ReadingDifference } from "../../../shared/api.ts";
import type { ContactKind, OrgKind, TagCategory, UiLanguage } from "../../../shared/vocab.ts";
import { ApiError, isErrorCode } from "../../data/client.ts";
import { errorText } from "../../data/errors.ts";
import { type TranslateFn, timestamp } from "../../i18n/index.tsx";
import { fieldLabel } from "../overview/logic.ts";

export function comparisonError(t: TranslateFn, error: Error, language: UiLanguage) {
	const message = errorText(t, error, {
		conflict: "cards.conflict",
		bad_request: "cards.invalidDestination",
	});
	if (!(error instanceof ApiError)) return message;
	const { missing, field, which, usage, limit, resetsAt } = error.details;
	if (field === "front" || error.code === "not_found") return t("cards.compare.noFront");
	if (error.reason === "no_provider") return t("cards.manual");
	switch (missing) {
		case "apiKey":
			return `${message} · ${t("admin.key")}`;
		case "model":
			return `${message} · ${t("admin.model")}`;
		case "baseUrl":
			return `${message} · ${t("admin.base")}`;
	}
	if (error.code === "quota_exceeded" && typeof resetsAt === "string")
		return [
			message,
			t(which === "calls" ? "admin.calls" : "admin.tokenCount"),
			`${usage}/${limit}`,
			t("admin.resetsAt", { at: timestamp(resetsAt, language) }),
		].join(" · ");
	return message;
}

export function progress(t: TranslateFn, { status, reason }: ComparisonItem) {
	if (status === "stale") return t("cards.compare.stale");
	if (status === "queued") return t("cards.extraction.pending");
	if (status === "failed") {
		const why = errorText(t, {
			code: isErrorCode(reason) ? reason : "upstream_failed",
			reason: reason ?? null,
			details: {},
		});
		return [t("cards.extraction.failed"), why].join(" · ");
	}
	return t(`cards.extraction.${status}`);
}

export function pollInterval(data: ReadingComparison | undefined) {
	return data?.items.some(({ status }) => status === "queued" || status === "running")
		? 3000
		: false;
}

function display(t: TranslateFn, path: string, value: string) {
	if (!value) return t("cards.compare.none");
	if (path.endsWith(".kind")) return t(`cards.contacts.${value as ContactKind}`);
	if (path.endsWith(".organizationKind")) return t(`cards.orgs.${value as OrgKind}`);
	if (path.endsWith(".category")) return t(`tagCategories.${value as TagCategory}`);
	return value;
}

function groupName(t: TranslateFn, path: string) {
	const numbered = /(?:^|\.)(titles|contacts|sharedContacts|tags|otherText)\[(\d+)\]/.exec(path);
	if (!numbered) return fieldLabel(path, t);
	const name = numbered[1] === "tags" ? t("cards.tag") : fieldLabel(path, t);
	return `${name} ${Number(numbered[2]) + 1}`;
}

export function differenceGroups(t: TranslateFn, item: ComparisonItem) {
	const marks = new Set(
		item.uncertain?.map((mark) => mark.path.replace(/^suggestedTags\[/, "tags[")),
	);
	const groups = new Map<string, ReadingDifference[]>();
	for (const diff of item.differences ?? []) {
		const key = diff.path.replace(
			/\.(local|latin|label|value|valueLatin|extension|kind|category|name)$/,
			"",
		);
		const group = groups.get(key) ?? [];
		group.push(diff);
		groups.set(key, group);
	}
	return [...groups].map(([key, group]) => ({
		key,
		name: groupName(t, key),
		readOnly: !!item.personId && key.startsWith("otherText["),
		fields: group.map(({ path, saved, read }) => ({
			path,
			label: path.endsWith(".category") ? t("cards.category") : fieldLabel(path, t),
			uncertain: marks.has(path) || marks.has(key),
			saved: display(t, path, saved),
			read: display(t, path, read),
		})),
	}));
}

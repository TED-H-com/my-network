import { expect, it } from "vitest";
import type { ComparisonItem } from "../../../shared/api.ts";
import { ApiError } from "../../data/client.ts";
import { timestamp, translate } from "../../i18n/index.tsx";
import { comparisonError, differenceGroups, pollInterval, progress } from "./comparisonModel.ts";

it("polls only until every requested reading has settled", () => {
	const data = (...statuses: ComparisonItem["status"][]) => ({
		createdAt: "",
		items: statuses.map((status) => ({ cardId: "card", status })),
	});
	expect(pollInterval(undefined)).toBe(false);
	expect(pollInterval(data("done", "running"))).toBe(3000);
	expect(pollInterval(data("queued", "failed"))).toBe(3000);
	expect(pollInterval(data("done", "failed", "stale"))).toBe(false);
});
for (const lang of ["en", "zh-TW"] as const) {
	const t = translate.bind(null, lang);
	it(`explains comparison refusals and failures in ${lang}`, () => {
		const explain = (error: Error) => comparisonError(t, error, lang);
		expect(explain(new Error("local"))).toBe("local");
		expect(explain(new ApiError("bad_request", "", 400, { field: "front" }))).toBe(
			t("cards.compare.noFront"),
		);
		expect(explain(new ApiError("not_found", "", 404))).toBe(t("cards.compare.noFront"));
		expect(explain(new ApiError("bad_request", "", 400))).toBe(t("cards.invalidDestination"));
		expect(explain(new ApiError("conflict", "", 409))).toBe(t("cards.conflict"));
		expect(explain(new ApiError("not_configured", "", 409, { reason: "no_provider" }))).toBe(
			t("cards.manual"),
		);
		for (const [missing, key] of [
			["apiKey", "admin.key"],
			["model", "admin.model"],
			["baseUrl", "admin.base"],
		] as const)
			expect(explain(new ApiError("not_configured", "", 409, { missing }))).toBe(
				`${t("errors.notConfigured")} · ${t(key)}`,
			);
		for (const which of ["calls", "tokens"]) {
			const details = { which, usage: 2, limit: 3, resetsAt: "2027-01-01T00:00:00Z" };
			const message = explain(new ApiError("quota_exceeded", "", 429, details));
			expect(message).toContain(t(which === "calls" ? "admin.calls" : "admin.tokenCount"));
			expect(message).toContain("2/3");
			expect(message).toContain(timestamp(details.resetsAt, lang));
			expect(explain(new ApiError("conflict", "", 409, details))).toBe(t("cards.conflict"));
		}
		expect(explain(new ApiError("quota_exceeded", "", 429))).toBe(t("admin.quotaReached"));
		const failed = (reason: string) => progress(t, { cardId: "", status: "failed", reason });
		expect(failed("auth")).toContain(t("errors.serviceAuth"));
		expect(failed("upstream_timeout")).toContain(t("errors.upstreamTimeout"));
		expect(failed("destination_changed")).toContain(t("cards.destinationChanged"));
		expect(failed("not_requested")).toContain(t("cards.compare.consent"));
		expect(failed("reading_selection")).toContain(t("cards.compare.incomplete"));
		expect(failed("unknown")).toContain(t("errors.upstreamFailed"));
		for (const [status, key] of [
			["queued", "cards.extraction.pending"],
			["running", "cards.extraction.running"],
			["done", "cards.extraction.done"],
			["stale", "cards.compare.stale"],
		] as const)
			expect(progress(t, { cardId: "", status })).toBe(t(key));
	});
	it(`groups indexed fields and labels uncertain scripts and absent values in ${lang}`, () => {
		const item: ComparisonItem = {
			cardId: "",
			status: "done",
			uncertain: [
				{ path: "person.name.local", reason: "Light" },
				{ path: "suggestedTags[0]", reason: "Ink" },
			],
			differences: [
				{ path: "person.name.local", saved: "甲", read: "乙" },
				{ path: "person.name.latin", saved: "Ink", read: "" },
				{ path: "identities[0].organizationKind", saved: "company", read: "guild" },
				{ path: "sharedContacts[1].kind", saved: "", read: "line" },
				{ path: "tags[0].name", saved: "", read: "Ink" },
				{ path: "tags[0].category", saved: "", read: "region" },
				{ path: "otherText[0]", saved: "", read: "Words" },
			],
		};
		const groups = differenceGroups(t, item);
		expect(groups).toMatchObject([
			{
				name: t("cards.name"),
				fields: [
					{ uncertain: true, saved: "甲", read: "乙" },
					{ uncertain: false, saved: "Ink", read: t("cards.compare.none") },
				],
			},
			{ fields: [{ saved: t("cards.orgs.company"), read: t("cards.orgs.guild") }] },
			{
				name: `${t("overview.fields.sharedContacts")} 2`,
				fields: [{ read: t("cards.contacts.line") }],
			},
			{
				name: `${t("cards.tag")} 1`,
				fields: [
					{ uncertain: true },
					{ uncertain: true, label: t("cards.category"), read: t("tagCategories.region") },
				],
			},
			{ readOnly: false },
		]);
		expect(differenceGroups(t, { ...item, personId: "person" }).map((g) => g.readOnly)).toEqual([
			false,
			false,
			false,
			false,
			true,
		]);
	});
}

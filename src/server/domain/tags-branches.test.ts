import { afterEach, beforeEach, expect, it } from "vitest";
import { identity, person } from "../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import type { AppContext } from "../context.ts";
import { archivePerson } from "./lifecycle.ts";
import { mergePeople } from "./merge.ts";
import { normalizeContact } from "./normalize.ts";
import { getPerson, savePerson } from "./people.ts";
import { saveAiSettings, writeSetting } from "./settings.ts";
import { queueTagSuggestions, tagProfileOf } from "./tag-suggest.ts";
import { bulkTag, createTag, listTags, mergeTags, updateTag } from "./tags.ts";

let runtime: TestRuntime;
let ctx: AppContext;
beforeEach(async () => {
	runtime = await createTestRuntime();
	ctx = runtime.ctx;
});
afterEach(async () => runtime.dispose());

const tag = { name: "設計", category: "industry" } as const;
async function designer(latin: string) {
	const edit = person({ latin }, { identities: [identity({}, [{ latin: "Designer" }])] });
	return savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
}

it("returns the stored tag without logging a rename or revising its holders when only spaces change", async () => {
	const saved = await designer("David Wang");
	const { tag: stored } = await bulkTag(ctx, [saved.id], tag, "add", "owner");
	const before = await getPerson(ctx.db, saved.id);
	const history = () => ctx.db.selectFrom("change_log").selectAll().orderBy("id").execute();
	const original = await history();
	expect(await updateTag(ctx, stored.id, { ...tag, name: " 設計 ", base: tag }, "owner")).toEqual(
		stored,
	);
	expect(await history()).toEqual(original);
	expect(await getPerson(ctx.db, saved.id)).toEqual(before);
});

it("refuses to merge a tag into itself and keeps it available", async () => {
	const stored = await createTag(ctx, tag, "owner");
	await expect(mergeTags(ctx, stored.id, stored.id, "owner")).rejects.toMatchObject({
		code: "bad_request",
		message: "A tag cannot be merged into itself",
	});
	expect(await listTags(ctx.db)).toEqual([{ ...stored, personCount: 0 }]);
});

it("rejects the entire bulk tag edit if one selected contact has since merged", async () => {
	const kept = await designer("David Wang");
	const merged = await designer("D. Wang");
	await mergePeople(ctx, kept.id, merged.id, "owner");
	await expect(bulkTag(ctx, [kept.id, merged.id], tag, "add", "owner")).rejects.toMatchObject({
		code: "conflict",
		message: "One of these people was merged into another one",
	});
	expect(await listTags(ctx.db)).toEqual([]);
	expect((await getPerson(ctx.db, kept.id)).tags).toEqual([]);
});

it("retains a freelance title in the tag profile without inventing an organization or its kind", async () => {
	const saved = await designer("David Wang");
	expect(await tagProfileOf(ctx.db, saved)).toEqual({
		roles: [
			{
				organization: { local: "", latin: "" },
				organizationKind: null,
				department: { local: "", latin: "" },
				titles: [{ local: "", latin: "Designer" }],
				current: true,
			},
		],
		addresses: [],
		otherText: [],
	});
});

it("skips an entirely archived suggestion batch even when billed calls are paused", async () => {
	const { id } = await designer("David Wang");
	await saveAiSettings(ctx, {
		provider: "openai",
		model: "local",
		baseUrl: null,
		apiKey: "test-only",
	});
	await writeSetting(ctx.db, ctx.now().toISOString(), "aiLimits", {
		monthlyCalls: 0,
		monthlyTokens: null,
		warningPercent: 80,
	});
	await expect(queueTagSuggestions(ctx, [id])).rejects.toMatchObject({ code: "quota_exceeded" });
	await archivePerson(ctx, id, "owner");
	expect(await queueTagSuggestions(ctx, [id])).toEqual({ queued: 0, alreadyQueued: 0, skipped: 1 });
	expect(await ctx.db.selectFrom("job").select("id").execute()).toEqual([]);
});

it("rejects a social handle containing only spaces after Unicode normalization", () => {
	expect(normalizeContact("line", "　 \t", "TW")).toEqual({
		normalized: "",
		extension: "",
		plausible: false,
	});
});

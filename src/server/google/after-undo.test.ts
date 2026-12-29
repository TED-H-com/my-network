import { expect, it } from "vitest";
import { googleFixture } from "../../../test/helpers/google.ts";
import { contact, person } from "../../../test/helpers/people.ts";
import { deletePerson } from "../domain/lifecycle.ts";
import { mergePeople, undoMergePeople } from "../domain/merge.ts";
import { savePerson } from "../domain/people.ts";
import { reviewPayload } from "../domain/review.ts";
import { answerReviewItem } from "../domain/review-actions.ts";
import { googleStatus, googleWorker, queueReceive, queueSend } from "./jobs.ts";
import { readAgreement, readBaseline } from "./mapping.ts";

const fixture = googleFixture();
const original = "+886912111222";
const other = "+886911555666";
const replacement = "+886933777888";
const mobile = (value: string) => ({ type: "Mobile", value });
const relabelled = { type: "Work", value: other };

async function sync(direction: "send" | "receive") {
	const { ctx } = fixture();
	const { id } = await (direction === "send" ? queueSend : queueReceive)(ctx);
	await googleWorker(ctx).idle();
	const { last, lastReceive } = await googleStatus(ctx);
	const result = direction === "send" ? last : lastReceive;
	expect(result).toMatchObject({ jobId: id, error: null, failed: 0 });
	return result;
}

function link(id: string) {
	return fixture()
		.ctx.db.selectFrom("google_link")
		.selectAll()
		.where("person_id", "=", id)
		.executeTakeFirstOrThrow();
}

async function question(kind: "google_conflict" | "google_update") {
	const row = await fixture()
		.ctx.db.selectFrom("review_item")
		.selectAll()
		.where("kind", "=", kind)
		.where("status", "=", "open")
		.executeTakeFirstOrThrow();
	const payload = reviewPayload(row, kind);
	const { hash, etag } = payload;
	return { id: row.id, payload, hash, etag };
}

async function add(latin: string, phones: string[] = []) {
	const edit = person({ latin }, { contacts: phones.map((value) => contact("mobile", value)) });
	return (await savePerson(fixture().ctx, null, { edit, baseUpdatedAt: null }, "owner")).id;
}

async function setup(accepted = mobile(replacement)) {
	const { ctx, control, connect } = fixture();
	await connect();
	const keeper = await add("David Wang", [original]);
	expect(await sync("send")).toMatchObject({ created: 1 });
	const name = (await link(keeper)).resource_name;
	const source = await add("Meiching Lin", [other]);
	await mergePeople(ctx, keeper, source, "owner");
	expect(await sync("send")).toMatchObject({ updated: 1 });
	const phones = () => control.google.contacts.get(name)?.phoneNumbers;
	expect(phones()).toEqual([mobile(original), mobile(other)]);
	await undoMergePeople(ctx, source, "owner");
	const edit = async (phoneNumbers: ReturnType<typeof mobile>[]) => {
		control.google.edit(name, { phoneNumbers });
		expect(await sync("receive")).toMatchObject({ changed: 1 });
	};
	await edit([accepted, mobile(other)]);
	const { id, payload, hash, etag } = await question("google_conflict");
	expect(payload.received?.after.phones?.added).toEqual([accepted]);
	await answerReviewItem(
		ctx,
		id,
		{ action: "google_conflict", decision: "take_google", hash, etag },
		"owner",
	);
	const erase = () => deletePerson(ctx, source, { deleteCards: true }, "owner");
	return { ctx, keeper, edit, erase, phones, name };
}

async function expectClean(id: string, value = replacement) {
	const saved = (await link(id)).baseline_json;
	expect(saved).not.toContain(other);
	const agreement = readAgreement("phoneNumbers", readBaseline(saved).phoneNumbers);
	expect(agreement?.mine).toEqual([mobile(value)]);
	expect(agreement?.google).toContainEqual(mobile(value));
}

it("erases the returned phone after taking a keeper edit and still sends its removal", async () => {
	const { keeper, erase, phones } = await setup();
	await erase();
	await expectClean(keeper);
	expect(await sync("send")).toMatchObject({ updated: 1, conflicts: 0 });
	expect(phones()).toEqual([mobile(replacement)]);
});

it("cleans the inherited agreement and its merge snapshot before returning the link", async () => {
	const { ctx, keeper, erase } = await setup();
	const next = await add("Taylor");
	const merge = await mergePeople(ctx, next, keeper, "owner");
	expect(merge.googleLinkBeforeMerge?.baseline_json).toContain(other);
	await erase();
	await expectClean(next);
	const snapshot = await ctx.db
		.selectFrom("change_log")
		.select("after_json")
		.where("group_id", "=", merge.mergeId)
		.where("entity_type", "=", "merge")
		.executeTakeFirstOrThrow();
	expect(snapshot.after_json).not.toContain(other);
	await undoMergePeople(ctx, keeper, "owner");
	await expectClean(keeper);
});

it.each(["later", "keep_mine"] as const)(
	"erases the returned phone from Review after %s",
	async (decision) => {
		const { ctx, erase, edit } = await setup();
		await edit([mobile(replacement), relabelled]);
		const { id, payload, hash, etag } = await question("google_update");
		expect(JSON.stringify(payload.received)).toContain(other);
		await answerReviewItem(ctx, id, { action: "google_update", decision, hash, etag }, "owner");
		await erase();
		const rows = await ctx.db.selectFrom("review_item").selectAll().execute();
		expect(JSON.stringify(rows)).not.toContain(other);
	},
);

it("Keep mine removes a relabelled returned phone immediately and leaves the keeper edit intact", async () => {
	const { ctx, keeper, phones, edit } = await setup();
	await edit([mobile(replacement), relabelled]);
	const { id, payload, hash, etag } = await question("google_update");
	expect(JSON.stringify(payload.mine)).not.toContain(other);
	expect(JSON.stringify(payload.received?.before)).toContain(other);
	expect(JSON.stringify(payload.google)).toContain("Work");
	await answerReviewItem(
		ctx,
		id,
		{ action: "google_update", decision: "keep_mine", hash, etag },
		"owner",
	);
	expect(phones()).toEqual([mobile(replacement)]);
	await expectClean(keeper);
	expect(await sync("send")).toMatchObject({ unchanged: 1, conflicts: 0 });
	expect(phones()).toEqual([mobile(replacement)]);
});

it("tracks the returned occurrence through a reorder and a second Take Google’s", async () => {
	const { ctx, keeper, edit, erase, phones } = await setup();
	const latest = "+886922333444";
	await edit([mobile(other), mobile(latest)]);
	const { id, hash, etag } = await question("google_update");
	await answerReviewItem(
		ctx,
		id,
		{ action: "google_update", decision: "take_google", hash, etag },
		"owner",
	);
	await erase();
	await expectClean(keeper, latest);
	expect(await sync("send")).toMatchObject({ updated: 1, conflicts: 0 });
	expect(phones()).toEqual([mobile(latest)]);
});

it("asks again before deleting a Google relabel when erasure removed the unanswered question", async () => {
	const { ctx, keeper, edit, erase, phones } = await setup();
	await edit([mobile(replacement), relabelled]);
	await erase();
	const rows = await ctx.db.selectFrom("review_item").selectAll().execute();
	expect(JSON.stringify(rows)).not.toContain(other);
	expect(await sync("send")).toMatchObject({ conflicts: 1, updated: 0 });
	await expectClean(keeper);
	expect(phones()).toContainEqual(relabelled);
	const { id, hash, etag, payload } = await question("google_conflict");
	expect(JSON.stringify(payload.mine)).not.toContain(other);
	expect(payload.google.phones?.removed).toEqual([{ type: "Work", value: "…" }]);
	expect(JSON.stringify(payload)).not.toContain(other);
	await answerReviewItem(
		ctx,
		id,
		{ action: "google_conflict", decision: "send_mine", hash, etag },
		"owner",
	);
	expect(phones()).toEqual([mobile(replacement)]);
	await expectClean(keeper);
});

it("does not restore erased text when a further keeper edit is taken before sending", async () => {
	const { ctx, keeper, edit, erase, phones } = await setup();
	await erase();
	const latest = "+886922333444";
	await edit([mobile(other), mobile(latest)]);
	const { id, hash, etag } = await question("google_conflict");
	await answerReviewItem(
		ctx,
		id,
		{ action: "google_conflict", decision: "take_google", hash, etag },
		"owner",
	);
	await expectClean(keeper, latest);
	expect(await sync("send")).toMatchObject({ updated: 1, conflicts: 0 });
	expect(phones()).toEqual([mobile(latest)]);
});

it("preserves a keeper edit with the same number and a different label", async () => {
	const desk = { type: "Desk", value: other };
	const { keeper, erase, phones } = await setup(desk);
	await erase();
	const agreement = readAgreement(
		"phoneNumbers",
		readBaseline((await link(keeper)).baseline_json).phoneNumbers,
	);
	expect(agreement?.mine).toEqual([desk]);
	expect(agreement?.google).toEqual([desk, {}]);
	expect(agreement?.resend).toEqual([desk]);
	expect(await sync("send")).toMatchObject({ updated: 1, conflicts: 0 });
	expect(phones()).toEqual([desk]);
});

it("keeps a returned phone only when Keep Google’s accepts the send comparison", async () => {
	const { ctx, keeper, name, erase, phones } = await setup();
	const pending = readAgreement(
		"phoneNumbers",
		readBaseline((await link(keeper)).baseline_json).phoneNumbers,
	);
	expect(pending?.resend).toEqual([mobile(replacement)]);
	const rows = [mobile(replacement), relabelled];
	fixture().control.google.edit(name, { phoneNumbers: rows });
	expect(await sync("send")).toMatchObject({ conflicts: 1 });
	const { id, hash, etag, payload } = await question("google_conflict");
	expect(JSON.stringify(payload.google)).toContain(other);
	await answerReviewItem(
		ctx,
		id,
		{ action: "google_conflict", decision: "keep_google", hash, etag },
		"owner",
	);
	await erase();
	const saved = readAgreement(
		"phoneNumbers",
		readBaseline((await link(keeper)).baseline_json).phoneNumbers,
	);
	expect(saved?.google).toEqual([mobile(replacement), {}]);
	expect((await link(keeper)).baseline_json).not.toContain(other);
	expect(await sync("send")).toMatchObject({ unchanged: 1, conflicts: 0 });
	expect(phones()).toEqual(rows);
});

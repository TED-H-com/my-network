import { expect, it } from "vitest";
import { googleLeaseFixture } from "../../../test/helpers/google-lease.ts";
import { identity, person } from "../../../test/helpers/people.ts";
import { editFromDetail } from "../../shared/edit.ts";
import { deletePerson } from "../domain/lifecycle.ts";
import { getPerson, savePerson } from "../domain/people.ts";
import { readSetting, writeSetting } from "../domain/settings.ts";
import { bulkTag } from "../domain/tags.ts";
import { googleWorker, queueGoogleImport, queueSend } from "./jobs.ts";
import { linkIdentity } from "./mapping.ts";
import { answerGoogle } from "./sync.ts";

const { fixture, add, send, receive, finish, link, questions, conflict, takeOver, duringHold } =
	googleLeaseFixture();
const updatePath = "/v1/people:batchUpdateContacts";

async function editNote(id: string, note: string) {
	const { ctx } = fixture();
	const current = await getPerson(ctx.db, id);
	await savePerson(
		ctx,
		id,
		{ edit: { ...editFromDetail(current), note }, baseUpdatedAt: current.updatedAt },
		"owner",
	);
}

async function lateSend(id: string, edited = true) {
	const { ctx, control, advance } = fixture();
	const job = await queueSend(ctx);
	await ctx.db.updateTable("job").set({ max_attempts: 1 }).where("id", "=", job.id).execute();
	control.enqueue({}, {}, {}, { hold: "request" });
	const sending = googleWorker(ctx).idle();
	await duringHold(updatePath, async () => {
		if (edited) {
			advance(1);
			await editNote(id, "Edited while sending");
		}
		await takeOver();
	});
	await sending;
	expect(control.requests.at(-1)?.responseStatus).toBe(200);
}

it.each([false, true])(
	"recognizes a label accepted after lease loss (owner edit %s)",
	async (edited) => {
		const { ctx, control } = fixture();
		const tag = { name: "客戶", category: "relationship" } as const;
		const keeper = await add();
		const other = await add(person({ latin: "Meiching Lin" }));
		await bulkTag(ctx, [other], tag, "add", "owner");
		expect(await send()).toMatchObject({ created: 2 });
		const { resource_name: name } = await link(keeper);
		await bulkTag(ctx, [keeper], tag, "add", "owner");
		await lateSend(keeper, edited);
		expect(control.google.contacts.get(name)?.memberships).toHaveLength(2);
		expect(await receive()).toMatchObject({ changed: 0 });
		expect(await questions()).toEqual([]);
		expect(await send()).toMatchObject({ updated: edited ? 1 : 0, conflicts: 0 });
		if (edited)
			expect(control.google.contacts.get(name)?.biographies).toMatchObject([
				{ value: "Edited while sending" },
			]);
	},
);

it("remembers a declined job move after a late language change", async () => {
	const { ctx, control } = fixture();
	const id = await add(
		person(
			{ local: "王大明", latin: "David Wang" },
			{ identities: [identity({ latin: "North" }, [{ local: "主任", latin: "Director" }])] },
		),
	);
	await send();
	const { resource_name: name } = await link(id);
	await ctx.db.updateTable("organization").set({ name_latin: "South" }).execute();
	const past = [{ name: "North", title: "VP" }];
	control.google.edit(name, { organizations: past });
	expect(await send()).toMatchObject({ conflicts: 1 });
	const { row, answer } = await conflict();
	await answerGoogle(ctx, row, { ...answer, decision: "keep_google" });
	const before = JSON.parse((await link(id)).baseline_json).organizations;
	expect(before.keptPastJob).toBe(true);

	// Re-rendering the bilingual title advances its agreement even
	// though only the bilingual name needs writing.
	await writeSetting(ctx.db, ctx.now().toISOString(), "preferences", {
		...(await readSetting(ctx.db, "preferences")),
		language: "en",
	});
	await lateSend(id);
	expect(JSON.parse((await link(id)).baseline_json).organizations).toEqual(before);
	expect(await send()).toMatchObject({ conflicts: 0 });
	expect((await questions()).map((q) => q.status)).toEqual(["resolved"]);
	expect(control.google.contacts.get(name)?.organizations).toEqual(past);
	expect(control.google.contacts.get(name)?.biographies).toMatchObject([
		{ value: "Edited while sending" },
	]);
});

async function heldAnswer(refresh: boolean) {
	const { ctx, control } = fixture();
	const id = await add();
	await send();
	const { resource_name: name } = await link(id);
	control.google.edit(name, { biographies: [{ value: "Google note" }] });
	if (refresh) {
		// A separate send advances the link etag without accepting Google's note.
		await ctx.db.updateTable("person").set({ name_latin: "David Wu" }).execute();
		expect(await send()).toMatchObject({ updated: 1 });
	}
	await editNote(id, "Local note");
	expect(await send()).toMatchObject({ conflicts: 1 });
	const original = await link(id);
	const { row, answer } = await conflict();
	control.enqueue({}, {}, {}, { hold: "request" });
	const done = expect(
		answerGoogle(ctx, row, { ...answer, decision: "send_mine" }),
	).rejects.toMatchObject({ code: "conflict" });
	return { id, name, row, answer, original, done };
}

it("leaves the newer etag and agreement intact when a late answer follows Keep Google's", async () => {
	const { ctx, control, advance } = fixture();
	const { id, name, row, answer, original, done } = await heldAnswer(false);
	const newer = await duringHold(updatePath, async () => {
		advance(46_000);
		await answerGoogle(ctx, row, { ...answer, decision: "keep_google" });
		const newer = await link(id);
		expect(newer.etag).not.toBe(original.etag);
		expect(linkIdentity(newer.baseline_json)).toBe(linkIdentity(original.baseline_json));
		return newer;
	});
	await done;
	expect(control.google.contacts.get(name)?.biographies).toMatchObject([{ value: "Local note" }]);
	expect.soft(await link(id)).toEqual(newer);
	// The late write changed the version the owner just chose to keep.
	expect(await receive()).toMatchObject({ changed: 1 });
});

it("leaves a reimported contact alone when a late answer matches its resource and etag", async () => {
	const { ctx, control, advance } = fixture();
	const { id, name, original, done } = await heldAnswer(true);
	const rebound = await duringHold(updatePath, async () => {
		advance(46_000);
		await deletePerson(ctx, id, { deleteCards: true }, "owner");
		const preview = await queueGoogleImport(ctx, null);
		await finish(preview);
		await finish(
			await queueGoogleImport(ctx, {
				previewId: preview.id,
				decisions: [{ position: 1, action: "new" }],
			}),
		);
		const rebound = await ctx.db
			.selectFrom("google_link")
			.selectAll()
			.where("resource_name", "=", name)
			.executeTakeFirstOrThrow();
		expect(rebound.etag).toBe(original.etag);
		expect(linkIdentity(rebound.baseline_json)).not.toBe(linkIdentity(original.baseline_json));
		return rebound;
	});
	await done;
	expect(control.google.contacts.get(name)?.biographies).toMatchObject([{ value: "Local note" }]);
	expect.soft(await ctx.db.selectFrom("google_link").selectAll().execute()).toEqual([rebound]);
	expect(await receive()).toMatchObject({ changed: 1 });
});

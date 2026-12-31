import { expect, it } from "vitest";
import { googleFixture } from "../../../test/helpers/google.ts";
import { person } from "../../../test/helpers/people.ts";
import { held } from "../../../tools/mock-upstream/testkit.ts";
import { GOOGLE_REVIEW_KINDS } from "../../shared/vocab.ts";
import { mergePeople } from "../domain/merge.ts";
import { getPerson, savePerson } from "../domain/people.ts";
import { getReviewRow, reviewPayload } from "../domain/review.ts";
import { answerReviewItem } from "../domain/review-actions.ts";
import { defaultRegion, readSetting } from "../domain/settings.ts";
import { incomingPlan } from "./incoming.ts";
import { googleStatus, googleWorker, queueSend } from "./jobs.ts";
import { askGoogle } from "./links.ts";
import { googlePerson } from "./mapping.ts";

const fixture = googleFixture();
const note = "Call on Friday";
const mine = [{ value: note }];

async function send() {
	const { ctx } = fixture();
	const { id } = await queueSend(ctx);
	await googleWorker(ctx).idle();
	const { last } = await googleStatus(ctx);
	expect(last?.jobId).toBe(id);
	return last;
}

async function conflict() {
	const { ctx, control, connect, advance } = fixture();
	const api = await connect();
	const { db } = ctx;
	const add = (latin: string) =>
		savePerson(ctx, null, { edit: person({ latin }), baseUpdatedAt: null }, "owner");
	const sent = await add("David Wang");
	expect(await send()).toMatchObject({ created: 1 });
	const before = await db.selectFrom("google_link").selectAll().executeTakeFirstOrThrow();
	const resource = before.resource_name;
	control.google.edit(resource, { biographies: [{ value: "Call on Monday" }] });
	await db.updateTable("person").set({ note }).where("id", "=", sent.id).execute();
	expect(await send()).toMatchObject({ conflicts: 1 });
	const question = await db
		.selectFrom("review_item")
		.selectAll()
		.where("kind", "=", "google_conflict")
		.where("status", "=", "open")
		.executeTakeFirstOrThrow();
	advance(1000);
	const open = () =>
		db
			.selectFrom("review_item")
			.select(["id", "person_id", "kind"])
			.where("kind", "in", GOOGLE_REVIEW_KINDS)
			.where("status", "=", "open")
			.execute();
	async function expectSaved(owner: string) {
		const saved = control.google.contacts.get(resource);
		expect(saved?.biographies).toMatchObject(mine);
		expect(saved?.etag).not.toBe(before.etag);
		const links = await db.selectFrom("google_link").selectAll().execute();
		expect(links).toMatchObject([
			{
				person_id: owner,
				resource_name: resource,
				etag: saved?.etag,
				last_synced_at: ctx.now().toISOString(),
				last_error: "",
			},
		]);
		expect.assert(links[0]);
		expect(JSON.parse(links[0].baseline_json)).toMatchObject({
			biographies: { mine, google: mine },
		});
	}
	return { ctx, control, api, sent, resource, question, open, expectSaved, add };
}

it("records the accepted batch on the inherited link and leaves the keeper's question open", async () => {
	const { ctx, control, api, sent, resource, question, open, expectSaved, add } = await conflict();
	// Capture an incoming phone change before Google reverts it and the note.
	control.google.edit(resource, { phoneNumbers: [{ type: "home", value: "+886912345678" }] });
	const remote = await api.lookup(resource);
	expect.assert(remote);
	control.google.edit(resource, { biographies: [], phoneNumbers: [] });
	control.enqueue({}, {}, {}, { hold: "update" });
	const sending = send();
	await held(control, "update");
	expect(control.requests.at(-1)).toMatchObject({
		path: "/v1/people:batchUpdateContacts",
		body: { contacts: { [resource]: { biographies: mine } } },
	});
	const kept = await add("David");
	await mergePeople(ctx, kept.id, sent.id, "owner");
	const inherited = await ctx.db.selectFrom("google_link").selectAll().executeTakeFirstOrThrow();
	expect(inherited.person_id).toBe(kept.id);
	expect(await getReviewRow(ctx.db, question.id)).toMatchObject({
		person_id: sent.id,
		status: "dismissed",
	});

	// Open the keeper's incoming question through the same comparison and writer as Receive.
	const { language } = await readSetting(ctx.db, "preferences");
	const incoming = incomingPlan(
		googlePerson(await getPerson(ctx.db, kept.id), language),
		remote,
		await api.labels(),
		inherited.baseline_json,
		await defaultRegion(ctx.db),
	);
	await askGoogle(ctx.db, ctx.now().toISOString(), inherited, {
		conflict: incoming.payload,
		update: incoming.update,
	});
	const waiting = await open();
	expect(waiting).toMatchObject([{ person_id: kept.id, kind: "google_conflict" }]);
	control.release("update");
	expect(await sending).toMatchObject({ updated: 1, failed: 0 });
	await expectSaved(kept.id);
	expect(await open()).toEqual(waiting);
	expect((await getReviewRow(ctx.db, question.id)).status).toBe("dismissed");
});

it("leaves the sender's conflict open if only link ownership changes during Send mine", async () => {
	const { ctx, control, sent, resource, question, open, expectSaved, add } = await conflict();
	const { etag, hash } = reviewPayload(question, "google_conflict");
	control.enqueue({}, {}, {}, { hold: "update" });
	const answering = answerReviewItem(
		ctx,
		question.id,
		{
			action: "google_conflict",
			decision: "send_mine",
			etag,
			hash,
		},
		"owner",
	);
	await held(control, "update");
	expect(control.requests.at(-1)?.path).toBe("/v1/people:batchUpdateContacts");
	const kept = await add("David");
	// A full merge dismisses the question and fails verifyReview before updateLink.
	// Isolate the ownership change so the original person and question still match.
	await ctx.db
		.updateTable("google_link")
		.set({ person_id: kept.id })
		.where("resource_name", "=", resource)
		.execute();
	control.release("update");
	await answering;
	await expectSaved(kept.id);
	expect(await open()).toEqual([{ id: question.id, person_id: sent.id, kind: "google_conflict" }]);
});

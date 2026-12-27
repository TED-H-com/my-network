import { beforeEach, expect } from "vitest";
import { deletePerson } from "../../src/server/domain/lifecycle.ts";
import { savePerson } from "../../src/server/domain/people.ts";
import { reviewPayload } from "../../src/server/domain/review.ts";
import {
	googleStatus,
	googleWorker,
	queueReceive,
	queueSend,
} from "../../src/server/google/jobs.ts";
import { getJob } from "../../src/server/jobs/queue.ts";
import { held } from "../../tools/mock-upstream/testkit.ts";
import { googleFixture } from "./google.ts";
import { person } from "./people.ts";

export function googleLeaseFixture() {
	const fixture = googleFixture();
	beforeEach(async () => {
		await fixture().connect();
	});

	async function add(edit = person({ latin: "David Wang" })) {
		return (await savePerson(fixture().ctx, null, { edit, baseUpdatedAt: null }, "owner")).id;
	}

	async function finish({ id }: { id: string }) {
		const { ctx } = fixture();
		await googleWorker(ctx).idle();
		const job = await getJob(ctx.db, id);
		expect(job.status, job.lastError).toBe("done");
	}

	async function send() {
		const { ctx } = fixture();
		await finish(await queueSend(ctx));
		return (await googleStatus(ctx)).last;
	}

	async function receive() {
		const { ctx } = fixture();
		await finish(await queueReceive(ctx));
		return (await googleStatus(ctx)).lastReceive;
	}

	function link(personId: string) {
		return fixture()
			.ctx.db.selectFrom("google_link")
			.selectAll()
			.where("person_id", "=", personId)
			.executeTakeFirstOrThrow();
	}

	function questions() {
		return fixture().ctx.db.selectFrom("review_item").selectAll().orderBy("id").execute();
	}

	async function conflict() {
		const row = await fixture()
			.ctx.db.selectFrom("review_item")
			.selectAll()
			.where("kind", "=", "google_conflict")
			.where("status", "=", "open")
			.executeTakeFirstOrThrow();
		const { etag, hash } = reviewPayload(row, "google_conflict");
		return { row, answer: { action: "google_conflict", etag, hash } as const };
	}

	// Only advance the fixture clock. The first process still has time on
	// its monotonic deadline when the second one acquires the database lease.
	async function takeOver() {
		const { ctx, advance } = fixture();
		const id = await add(person({ latin: "Alex Chen" }));
		advance(46_000);
		await deletePerson(ctx, id, { deleteCards: true }, "owner");
	}

	async function duringHold<T>(path: string, action: () => Promise<T>) {
		const { control } = fixture();
		try {
			await held(control, "request");
			expect(control.requests.at(-1)?.path).toBe(path);
			return await action();
		} finally {
			control.release("request");
		}
	}

	return { fixture, add, finish, send, receive, link, questions, conflict, takeOver, duringHold };
}

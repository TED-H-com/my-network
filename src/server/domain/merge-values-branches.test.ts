import { describe, expect, it } from "vitest";
import { googleFixture } from "../../../test/helpers/google.ts";
import { identity, person } from "../../../test/helpers/people.ts";
import { bilingual } from "../../shared/bilingual.ts";
import type { PersonEdit } from "../../shared/edit.ts";
import type { AppContext } from "../context.ts";
import { googleStatus, googleWorker, queueReceive, queueSend } from "../google/jobs.ts";
import { deletePerson } from "./lifecycle.ts";
import { mergePeople, undoMergePeople } from "./merge.ts";
import { savePerson } from "./people.ts";
import { getReviewRow, reviewPayload } from "./review.ts";

const add = async (ctx: AppContext, edit: PersonEdit) =>
	(await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner")).id;
const keeper = (extra?: Partial<PersonEdit>) => person({ local: "林美晴" }, extra);
const source = (extra?: Partial<PersonEdit>) => person({ latin: "David Wang" }, extra);
const role = (department = "", note = "") =>
	identity({ latin: "Atlas" }, [{ latin: "Lead" }], {
		department: bilingual("", department),
		note,
	});

type Merge = Awaited<ReturnType<typeof mergePeople>>;
describe("Google agreements and questions about a transfer", () => {
	const fixture = googleFixture();

	async function sendMerged(into: PersonEdit, from: PersonEdit) {
		const { ctx, connect } = fixture();
		await connect();
		const record = await mergePeople(ctx, await add(ctx, into), await add(ctx, from), "owner");
		await queueSend(ctx);
		await googleWorker(ctx).idle();
		expect((await googleStatus(ctx)).last).toMatchObject({ created: 1, failed: 0 });
		return record;
	}

	function link(record: Merge) {
		return fixture()
			.ctx.db.selectFrom("google_link")
			.select(["resource_name", "baseline_json"])
			.where("person_id", "=", record.keptId)
			.executeTakeFirstOrThrow();
	}

	async function receive(record: Merge, edit: Record<string, unknown>) {
		const { ctx, control } = fixture();
		control.google.edit((await link(record)).resource_name, edit);
		await queueReceive(ctx);
		await googleWorker(ctx).idle();
		expect((await googleStatus(ctx)).lastReceive).toMatchObject({ changed: 1, failed: 0 });
		const row = await ctx.db
			.selectFrom("review_item")
			.selectAll()
			.where("person_id", "=", record.keptId)
			.where("kind", "in", ["google_update", "google_conflict"])
			.where("status", "=", "open")
			.executeTakeFirstOrThrow();
		expect.assert(row.kind === "google_update" || row.kind === "google_conflict");
		return { row, payload: reviewPayload(row, row.kind) };
	}

	it("erases a multiline role note from the keeper's Google agreement after undo and deletion", async () => {
		const { ctx } = fixture();
		const record = await sendMerged(
			keeper({ identities: [role()] }),
			source({ identities: [role("", "Night shift\nCall first")] }),
		);
		await undoMergePeople(ctx, record.mergedId, "owner");
		expect((await link(record)).baseline_json).toContain("Night shift\\n    Call first");
		await deletePerson(ctx, record.mergedId, { deleteCards: true }, "owner");
		const { baseline_json } = await link(record);
		expect(baseline_json).not.toMatch(/Night shift|Call first/);
		expect(JSON.parse(baseline_json)).toMatchObject({ reset: true, contributors: [] });
	});

	it("dismisses the destination preview on undo even with a shared employer", async () => {
		const { ctx } = fixture();
		const record = await sendMerged(
			keeper({ identities: [role("Sales")] }),
			source({ identities: [role("Research")] }),
		);
		const { row, payload } = await receive(record, {
			emailAddresses: [{ type: "work", value: "desk@example.org" }],
		});
		expect(payload.received?.destinations).toEqual([{ value: "desk@example.org", role: "Atlas" }]);
		await undoMergePeople(ctx, record.mergedId, "owner");
		expect((await getReviewRow(ctx.db, row.id)).status).toBe("dismissed");
	});
});

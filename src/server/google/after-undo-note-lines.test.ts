import { expect, it } from "vitest";
import { googleFixture } from "../../../test/helpers/google.ts";
import { contact, person } from "../../../test/helpers/people.ts";
import type { ContactEdit, PersonEdit } from "../../shared/edit.ts";
import { deletePerson } from "../domain/lifecycle.ts";
import { mergePeople, undoMergePeople } from "../domain/merge.ts";
import { getPerson, savePerson } from "../domain/people.ts";
import { reviewPayload } from "../domain/review.ts";
import { answerReviewItem } from "../domain/review-actions.ts";
import { googleStatus, googleWorker, queueReceive, queueSend } from "./jobs.ts";

const fixture = googleFixture();
const original = "+886912111222";
const other = "+886911555666";
const keeperNote = "Met David at Computex 2026.";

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

async function takeGoogle() {
	const { ctx } = fixture();
	const row = await ctx.db
		.selectFrom("review_item")
		.selectAll()
		.where("kind", "=", "google_conflict")
		.where("status", "=", "open")
		.executeTakeFirstOrThrow();
	const payload = reviewPayload(row, "google_conflict");
	const { hash, etag } = payload;
	await answerReviewItem(
		ctx,
		row.id,
		{ action: "google_conflict", decision: "take_google", hash, etag },
		"owner",
	);
	return payload;
}

async function add(
	latin: string,
	contacts: ContactEdit[],
	note = "",
	extra: Partial<PersonEdit> = {},
) {
	const edit = person({ latin }, { note, contacts, ...extra });
	return (await savePerson(fixture().ctx, null, { edit, baseUpdatedAt: null }, "owner")).id;
}

it("R22-C4 (check): an unrelated paragraph written in Google after the undo is flagged for a manual edit, as the Review card warns", async () => {
	const unrelated = "Ordered two crates in May.";
	const { ctx, control, connect } = fixture();
	await connect();
	const keeper = await add("David Wang", [contact("mobile", original)], keeperNote);
	expect(await sync("send")).toMatchObject({ created: 1 });
	const name = (await link(keeper)).resource_name;
	const source = await add(
		"Meiching Lin",
		[contact("mobile", other)],
		"Meiching prefers LINE and has a private clinic visit on Fridays.",
	);
	await mergePeople(ctx, keeper, source, "owner");
	expect(await sync("send")).toMatchObject({ updated: 1 });
	await undoMergePeople(ctx, source, "owner");
	control.google.edit(name, {
		biographies: [{ value: `${keeperNote}\n\n${unrelated}`, contentType: "TEXT_PLAIN" }],
	});
	expect(await sync("receive")).toMatchObject({ changed: 1 });
	const row = await ctx.db
		.selectFrom("review_item")
		.selectAll()
		.where("kind", "=", "google_conflict")
		.where("status", "=", "open")
		.executeTakeFirstOrThrow();
	// "Some changes to notes need a manual edit. Unless you edit them first, the next send replaces the parts My Network manages in Google."
	expect(reviewPayload(row, "google_conflict").received?.manual).toContain("notes");
	await takeGoogle();
	expect((await getPerson(ctx.db, keeper)).note).toBe(keeperNote);
	await deletePerson(ctx, source, { deleteCards: true }, "owner");
	expect((await getPerson(ctx.db, keeper)).note).toBe(keeperNote);
});

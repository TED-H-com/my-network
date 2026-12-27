import type { Db } from "../../src/server/db/schema.ts";
import { chunk } from "../../src/server/db/util.ts";
import { newId } from "../../src/shared/ids.ts";

/** Seed the card-link boundary without decoding hundreds of copies of the same image. */
export async function fillRoleCards(db: Db, templateId: string, people: string[]) {
	const card = await db
		.selectFrom("card")
		.selectAll()
		.where("id", "=", templateId)
		.executeTakeFirstOrThrow();
	for (const personId of people) {
		const role = await db
			.selectFrom("identity")
			.select("id")
			.where("person_id", "=", personId)
			.orderBy("sort_order")
			.executeTakeFirstOrThrow();
		const cards = Array.from({ length: 251 }, () => ({
			...card,
			id: newId(),
			client_key: null,
			status: "archived" as const,
			extraction_status: "skipped" as const,
			person_id: personId,
		}));
		for (const part of chunk(cards, 30)) await db.insertInto("card").values(part).execute();
		await db
			.insertInto("card_identity")
			.values(cards.map(({ id }) => ({ card_id: id, identity_id: role.id })))
			.execute();
	}
}

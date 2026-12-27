import { afterEach, beforeEach, expect, it } from "vitest";
import { contact, identity, person } from "../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../test/helpers/runtime.ts";
import { mergePeople } from "../server/domain/merge.ts";
import { getPerson, savePerson } from "../server/domain/people.ts";
import type { PersonEdit } from "./edit.ts";
import { mergeLimits, previewMergeLimit } from "./merge-preview.ts";

let runtime: TestRuntime;
beforeEach(async () => {
	runtime = await createTestRuntime({}, { now: () => new Date("2026-05-01T12:00:00Z") });
});
afterEach(async () => {
	await runtime.dispose();
});

async function add(latin: string, extra: Partial<PersonEdit>) {
	const { ctx } = runtime;
	const { id } = await savePerson(
		ctx,
		null,
		{ edit: person({ latin }, extra), baseUpdatedAt: null },
		"owner",
	);
	return getPerson(ctx.db, id);
}
const emails = (count: number) =>
	Array.from({ length: count }, (_, i) => contact("email", `desk${i}@example.org`));

it("counts phone and mobile as distinct stored details even for the same number", async () => {
	const number = "0912345678";
	const kept = await add("David Wang", {
		contacts: [contact("phone", number), ...emails(mergeLimits.contacts - 1)],
	});
	const source = await add("Dave Wang", { contacts: [contact("mobile", number)] });
	expect(kept.contacts[0]?.normalized).toBe(source.contacts[0]?.normalized);
	expect(previewMergeLimit(kept, source)).toBe("contacts");
	await expect(mergePeople(runtime.ctx, kept.id, source.id, "owner")).rejects.toMatchObject({
		details: { reason: "person_merge_limit", field: "contacts" },
	});
	expect((await getPerson(runtime.ctx.db, source.id)).contacts).toEqual(source.contacts);
});

it("breaks tied role positions by id and treats either missing position as zero before checking limits", async () => {
	const kept = await add("David Wang", {
		identities: [
			identity(
				{ latin: "Board" },
				Array.from({ length: mergeLimits.titles }, () => ({ latin: "Lead" })),
			),
			identity({ latin: "Office" }, [], {
				contacts: emails(mergeLimits.roleContacts),
				isPrimary: true,
			}),
		],
	});
	const source = await add("Dave Wang", {
		identities: [
			identity({ latin: "Board" }, [{ latin: "Lead" }, { latin: "Chair" }]),
			identity({ latin: "Office" }, [], { contacts: [contact("email", "new@example.org")] }),
		],
	});
	const { ctx } = runtime;
	const [office, board] = kept.identities;
	expect.assert(office && board);
	expect(board.id.localeCompare(office.id)).toBeLessThan(0);
	// Both combinations exceed a limit. The editor reads the board first despite the primary flag.
	await ctx.db
		.updateTable("identity")
		.set({ sort_order: 0 })
		.where("person_id", "=", kept.id)
		.execute();
	const tied = await getPerson(ctx.db, kept.id);
	await expect(mergePeople(ctx, kept.id, source.id, "owner")).rejects.toMatchObject({
		details: { reason: "person_merge_limit", field: "titles" },
	});
	expect(previewMergeLimit(tied, source)).toBe("titles");
	// v0.1.0 detail responses had no sortOrder, and the field is still optional, so either
	// side of the comparison may lack it.
	const legacy = { ...board };
	delete legacy.sortOrder;
	for (const identities of [
		[office, legacy],
		[legacy, office],
	]) {
		expect(previewMergeLimit({ ...kept, identities }, source)).toBe("titles");
	}
});

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { relationship, wangFirstCard } from "../../../test/helpers/drafts.ts";
import { renderTestCard } from "../../../test/helpers/images.ts";
import { contact, ouyang, wangDaming } from "../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { editFromDetail, type PersonEdit } from "../../shared/edit.ts";
import type { AppContext } from "../context.ts";
import { createCard } from "./cards.ts";
import { confirmCard } from "./confirm.ts";
import { getPerson } from "./people.ts";
import { snapshotPersonEdit } from "./people-read.ts";
import { applyPersonEdit } from "./person-edit.ts";

/**
 * The web editor starts from the person's detail and sends back the whole edit document. If the
 * detail-based document ever differed from the server's own snapshot, saving an untouched form
 * would change or drop data. These tests pin the two together.
 */
describe("the edit document built from a person's detail", () => {
	let runtime: TestRuntime;
	let ctx: AppContext;

	beforeEach(async () => {
		runtime = await createTestRuntime();
		ctx = runtime.ctx;
	});
	afterEach(async () => {
		await runtime.dispose();
	});

	const save = async (personId: string | null, edit: PersonEdit) =>
		(
			await ctx.db.transaction().execute((tx) =>
				applyPersonEdit(tx, ctx.now().toISOString(), personId, edit, {
					actor: "owner",
					action: personId === null ? "create" : "update",
					defaultRegion: "TW",
				}),
			)
		).personId;

	async function expectParity(personId: string) {
		const fromServer = await snapshotPersonEdit(ctx.db, personId);
		expect(fromServer).not.toBeNull();
		expect(editFromDetail(await getPerson(ctx.db, personId))).toEqual(fromServer);
	}

	it("matches for people typed in by hand, with tags of both origins and a follow-up", async () => {
		await expectParity(await save(null, wangDaming()));
		await expectParity(await save(null, ouyang()));
	});

	it("matches for a person from a card, then edited: past titles, retired contacts, a new role", async () => {
		const card = await createCard(ctx, { front: await renderTestCard() });
		const { personId } = await confirmCard(
			ctx,
			card.id,
			{
				draft: wangFirstCard(),
				personId: null,
				baseUpdatedAt: null,
				isSelf: false,
				relationship: relationship({ receivedDate: "2026-11-03", occasion: "半導體展" }),
				faceIds: [],
			},
			"owner",
		);
		await expectParity(personId);

		const base = await snapshotPersonEdit(ctx.db, personId);
		if (base === null) throw new Error("person missing");
		const [first, ...others] = base.identities;
		if (first === undefined) throw new Error("the card made no role");
		const edited: PersonEdit = {
			...base,
			note: "在展場認識",
			nextFollowupDate: "2027-02-01",
			nextFollowupNote: "寄樣品",
			identities: [
				{
					...first,
					titles: first.titles.map((title, i) =>
						i === 0 ? { ...title, isCurrent: false } : title,
					),
					contacts: first.contacts.map((entry, i) =>
						i === 0 ? { ...entry, status: "retired" as const } : entry,
					),
				},
				...others,
				...ouyang().identities.map((role) => ({ ...role, isPrimary: false })),
			],
			contacts: [...base.contacts, contact("email", "david.home@example.com", { label: "私人" })],
			tags: [...base.tags, { name: "半導體", category: "industry", source: "ai" }],
		};
		await save(personId, edited);
		await expectParity(personId);
	});
});

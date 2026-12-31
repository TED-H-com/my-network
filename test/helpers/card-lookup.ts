import type { AppContext } from "../../src/server/context.ts";
import { createCardWithDraft } from "../../src/server/domain/cards.ts";
import { confirmCard } from "../../src/server/domain/confirm.ts";
import { archiveCard } from "../../src/server/domain/lifecycle.ts";
import { draft, draftIdentity, relationship } from "./drafts.ts";
import { renderTestCard } from "./images.ts";

// The phrase appears on the cards but has no corresponding contact field.
export async function lookupCards(ctx: AppContext) {
	const query = "星紙🌙";
	const front = await renderTestCard({ lines: [query] });
	const fields = draft(
		{ local: "雲小星", latin: "Kit Cloud" },
		[draftIdentity({ local: "雲海", latin: "Cloud\nPress" }, [])],
		{ otherText: [query] },
	);
	const meeting = relationship({ receivedDate: "2026-11-12" });
	const add = async (value = fields) =>
		(await createCardWithDraft(ctx, { front, draft: value, relationship: meeting })).id;
	const older = await add();
	const linked = draft({ latin: "Linked Quill" }, []);
	const confirmed = await add(linked);
	const { personId } = await confirmCard(
		ctx,
		confirmed,
		{
			draft: linked,
			relationship: meeting,
			faceIds: [],
			personId: null,
			baseUpdatedAt: null,
			isSelf: false,
		},
		"owner",
	);
	const newer = await add();
	const archived = await add();
	await archiveCard(ctx, archived, "owner");
	const unlinked = await createCardWithDraft(ctx, {
		front,
		draft: draft({ latin: "Other Draft" }, []),
	});
	return { query, older, newer, confirmed, archived, personId, unlinked };
}

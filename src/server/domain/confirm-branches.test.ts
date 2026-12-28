import { expect, it } from "vitest";
import { draft, draftIdentity, relationship } from "../../../test/helpers/drafts.ts";
import { renderTestCard } from "../../../test/helpers/images.ts";
import { identity, person } from "../../../test/helpers/people.ts";
import { createTestRuntime } from "../../../test/helpers/runtime.ts";
import { bilingual } from "../../shared/bilingual.ts";
import { editFromDetail } from "../../shared/edit.ts";
import { createCard } from "./cards.ts";
import { confirmCard } from "./confirm.ts";
import { savePerson } from "./people.ts";
import { snapshotPersonEdit } from "./people-read.ts";

it.for([
	{
		script: "Latin",
		name: bilingual("", "Example Technology Co., Ltd."),
		localKey: "",
		latinKey: "exampletechnology",
	},
	{ script: "local", name: bilingual("範例科技股份有限公司"), localKey: "范例科技", latinKey: "" },
])(
	"fills only the printed $script name and search key when the earlier organization text was lost",
	async ({ name, localKey, latinKey }, { onTestFinished }) => {
		const at = "2026-12-26T09:00:00.000Z";
		const runtime = await createTestRuntime({}, { now: () => new Date(at) });
		onTestFinished(() => runtime.dispose());
		const { ctx } = runtime;
		const { db } = ctx;
		// Both databases strip NUL characters from text columns. The existing role
		// still points to the organization even when its only name was stripped.
		const edit = person(
			{ local: "王大明" },
			{ identities: [identity({ local: "\u0000" }, [{ local: "經理" }])] },
		);
		const stored = await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
		const before = editFromDetail(stored);
		const role = before.identities[0];
		expect.assert(role?.id && role.organizationId);
		expect(role.organization).toEqual(bilingual());
		const { id: cardId } = await createCard(ctx, { front: await renderTestCard() });
		const cardDraft = draft(stored.name, [
			draftIdentity(name, [{ local: "經理" }], { identityId: role.id }),
		]);
		const personId = stored.id;
		const result = await confirmCard(
			ctx,
			cardId,
			{
				draft: cardDraft,
				personId,
				baseUpdatedAt: stored.updatedAt,
				isSelf: false,
				relationship: relationship(),
				faceIds: [],
			},
			"owner",
		);
		expect(result).toEqual({
			cardId,
			personId,
			created: false,
			identityIds: [role.id],
			reviewItemIds: [],
		});
		const linked = { ...role, cardIds: [cardId] };
		expect(await snapshotPersonEdit(db, personId)).toEqual({
			...before,
			identities: [{ ...linked, organization: name }],
		});
		expect(
			await db
				.selectFrom("organization")
				.select(["id", "name_local", "name_latin", "name_key_local", "name_key_latin"])
				.execute(),
		).toEqual([
			{
				id: role.organizationId,
				name_local: name.local,
				name_latin: name.latin,
				name_key_local: localKey,
				name_key_latin: latinKey,
			},
		]);
		expect(
			await db
				.selectFrom("card")
				.select(["id", "person_id", "status", "confirmed_at", "draft_json"])
				.execute(),
		).toEqual([
			{
				id: cardId,
				person_id: personId,
				status: "confirmed",
				confirmed_at: at,
				draft_json: JSON.stringify(cardDraft),
			},
		]);
		expect(await db.selectFrom("review_item").selectAll().execute()).toEqual([]);
		const changes = await db
			.selectFrom("change_log")
			.selectAll()
			.where("action", "!=", "create")
			.orderBy("id")
			.execute();
		const group = changes[0]?.group_id;
		expect.assert(group);
		const common = { id: expect.any(String), group_id: group, created_at: at, actor: "owner" };
		expect(changes).toEqual([
			{
				...common,
				entity_type: "person",
				entity_id: personId,
				action: "confirm_card",
				before_json: JSON.stringify(before),
				after_json: JSON.stringify({ ...before, identities: [linked] }),
			},
			{
				...common,
				entity_type: "organization",
				entity_id: role.organizationId,
				action: "fill",
				before_json: JSON.stringify({ name: bilingual() }),
				after_json: JSON.stringify({ name }),
			},
			{
				...common,
				entity_type: "card",
				entity_id: cardId,
				action: "confirm",
				before_json: JSON.stringify({ status: "draft", personId: null }),
				after_json: JSON.stringify({ status: "confirmed", personId, faceIds: [] }),
			},
		]);
	},
);

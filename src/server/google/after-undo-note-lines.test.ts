import { expect, it } from "vitest";
import { draft, relationship } from "../../../test/helpers/drafts.ts";
import { googleFixture } from "../../../test/helpers/google.ts";
import { renderTestCard } from "../../../test/helpers/images.ts";
import { contact, identity, person } from "../../../test/helpers/people.ts";
import { type ContactEdit, editFromDetail, type PersonEdit } from "../../shared/edit.ts";
import { createCard } from "../domain/cards.ts";
import { confirmCard } from "../domain/confirm.ts";
import { deletePerson } from "../domain/lifecycle.ts";
import { mergePeople, undoMergePeople } from "../domain/merge.ts";
import { getPerson, savePerson } from "../domain/people.ts";
import { reviewPayload } from "../domain/review.ts";
import { answerReviewItem } from "../domain/review-actions.ts";
import { googleStatus, googleWorker, queueReceive, queueSend } from "./jobs.ts";
import { readBaseline } from "./mapping.ts";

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

async function reviewText() {
	return JSON.stringify(await fixture().ctx.db.selectFrom("review_item").selectAll().execute());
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

async function takenAfterUndo(
	sourceContacts: ContactEdit[],
	sourceNote: string,
	edit: (bio: string) => string,
	options: {
		keeper?: Partial<PersonEdit>;
		source?: Partial<PersonEdit>;
		legacyMerge?: boolean;
		secondTake?: string;
		cardNote?: string;
		addToKeeper?: ContactEdit;
	} = {},
) {
	const { ctx, control, connect } = fixture();
	await connect();
	const keeper = await add("David Wang", [contact("mobile", original)], keeperNote, options.keeper);
	expect(await sync("send")).toMatchObject({ created: 1 });
	const name = (await link(keeper)).resource_name;
	const source = await add(
		"Meiching Lin",
		[contact("mobile", other), ...sourceContacts],
		sourceNote,
		options.source,
	);
	if (options.cardNote) {
		const card = await createCard(ctx, { front: await renderTestCard() });
		await confirmCard(
			ctx,
			card.id,
			{
				draft: draft({}, []),
				personId: source,
				isSelf: false,
				baseUpdatedAt: null,
				relationship: relationship({ note: options.cardNote }),
				faceIds: [],
			},
			"owner",
		);
	}
	const { mergeId, ...record } = await mergePeople(ctx, keeper, source, "owner");
	if (options.legacyMerge) {
		delete record.originals;
		await ctx.db
			.updateTable("change_log")
			.set({ after_json: JSON.stringify(record) })
			.where("entity_type", "=", "merge")
			.where("group_id", "=", mergeId)
			.execute();
	}
	expect(await sync("send")).toMatchObject({ updated: 1 });
	const biography = () => {
		const rows = control.google.contacts.get(name)?.biographies as { value?: string }[] | undefined;
		return String(rows?.[0]?.value ?? "");
	};
	const merged = biography();
	await undoMergePeople(ctx, source, "owner");
	const edited = edit(merged);
	control.google.edit(name, { biographies: [{ value: edited, contentType: "TEXT_PLAIN" }] });
	expect(await sync("receive")).toMatchObject({ changed: 1 });
	await takeGoogle();
	await expectHistory(keeper, edited);
	if (options.secondTake) {
		control.google.edit(name, {
			biographies: [{ value: options.secondTake, contentType: "TEXT_PLAIN" }],
		});
		expect(await sync("receive")).toMatchObject({ changed: 1 });
		const payload = await takeGoogle();
		expect(payload.received?.before.notes).toMatchObject({ entries: [{ value: edited }] });
	}
	if (options.addToKeeper) {
		const detail = await getPerson(ctx.db, keeper);
		const edit = editFromDetail(detail);
		edit.contacts.push(options.addToKeeper);
		await savePerson(ctx, keeper, { edit, baseUpdatedAt: detail.updatedAt }, "owner");
	}
	await deletePerson(ctx, source, { deleteCards: true }, "owner");
	return { ctx, keeper, merged, edited, biography, name };
}

async function check(secret: string, setup: Awaited<ReturnType<typeof takenAfterUndo>>) {
	const { ctx, keeper, biography } = setup;
	const afterDeletion = {
		agreement: (await link(keeper)).baseline_json.includes(secret),
		review: (await reviewText()).includes(secret),
		keeperNote: (await getPerson(ctx.db, keeper)).note.includes(secret),
	};
	await expectMarker(keeper);
	expect(await sync("send")).toMatchObject({ conflicts: 0 });
	const afterSend = {
		agreement: (await link(keeper)).baseline_json.includes(secret),
		google: biography().includes(secret),
	};
	expect.soft({ afterDeletion, afterSend }).toEqual({
		afterDeletion: { agreement: false, review: false, keeperNote: false },
		afterSend: { agreement: false, google: false },
	});
}

it("R22-C1: Meiching's WeChat line edited in Google and taken after the undo is gone once she is deleted (she has no note)", async () => {
	const setup = await takenAfterUndo([contact("wechat", "meiching_clinic")], "", (bio) =>
		bio.replace("meiching_clinic", "meiching_clinic88"),
	);
	expect(setup.merged).toContain("wechat: meiching_clinic");
	await check("meiching_clinic", setup);
});

it("R22-C2: the same with a note of hers in the paragraph above that Google removed", async () => {
	const setup = await takenAfterUndo(
		[contact("telegram", "meiching_tw")],
		"Prefers calls after six on weekdays.",
		(bio) =>
			bio
				.replace("\n\nPrefers calls after six on weekdays.", "")
				.replace("meiching_tw", "meiching_tw2"),
	);
	expect(setup.merged).toContain("telegram: meiching_tw");
	await check("meiching_tw", setup);
});

it("R22-C-control: her own note paragraph edited by one word is withheld (R21-G6 shape)", async () => {
	const setup = await takenAfterUndo([], "Meiching has a private clinic visit on Fridays.", (bio) =>
		bio.replace("Fridays", "Thursdays"),
	);
	await check("private clinic visit", setup);
});

it("R22-C3 (check): her Chinese paragraph without spaces, edited by one word, is withheld", async () => {
	const setup = await takenAfterUndo([], "美清每週五下午在私人診所看診", (bio) =>
		bio.replace("週五", "週四"),
	);
	await check("私人診所", setup);
});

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

async function expectMarker(keeper: string) {
	const saved = readBaseline((await link(keeper)).baseline_json).biographies;
	expect(saved).toMatchObject({ google: [{}], redacted: { 0: { managed: true } } });
	expect(saved).not.toHaveProperty("resend");
}

async function expectHistory(keeper: string, value: string) {
	const saved = readBaseline((await link(keeper)).baseline_json).biographies;
	expect(saved).toMatchObject({ google: [{ value }], resend: [{ value }] });
	expect(saved).not.toHaveProperty("redacted");
}

it("clears an unchanged account line when Google edited another paragraph", async () => {
	const setup = await takenAfterUndo([contact("wechat", "meiching_clinic")], "", (bio) =>
		bio.replace("Computex", "Taipei"),
	);
	expect(setup.edited).toContain("wechat: meiching_clinic");
	await check("meiching_clinic", setup);
});

it("withholds an edited account when the merge recorded only its ID", async () => {
	const setup = await takenAfterUndo(
		[contact("wechat", "meiching_clinic")],
		"",
		() => "Message meiching_clinic88.",
		{ legacyMerge: true },
	);
	expect(setup.merged).toContain("wechat: meiching_clinic");
	await check("meiching_clinic88", setup);
});

it("recognizes the account kind after Google rewrites the prefix and handle", async () => {
	const setup = await takenAfterUndo([contact("wechat", "meiching_clinic")], "", (bio) =>
		bio.replace("wechat: meiching_clinic", "WeChat ID meiching88"),
	);
	expect(setup.edited).toContain("WeChat ID meiching88");
	await check("meiching88", setup);
});

it("recognizes a note phrase rewritten in fullwidth letters", async () => {
	const setup = await takenAfterUndo(
		[],
		"Clinic visits on Fridays.",
		() => "Plan visits on Ｆｒｉｄａｙｓ instead.",
	);
	expect(setup.merged).toContain("Clinic visits on Fridays.");
	await check("Ｆｒｉｄａｙｓ", setup);
});

const bothAccounts = {
	keeper: { contacts: [contact("mobile", original), contact("wechat", "david_tw")] },
};

it("keeps the comparison when Google removes Meiching's line and leaves David's WeChat intact", async () => {
	const { keeper, merged, edited } = await takenAfterUndo(
		[contact("wechat", "meiching_tw")],
		"",
		(bio) => bio.replace("\nwechat: meiching_tw", "").replace("Computex", "Taipei"),
		bothAccounts,
	);
	expect(merged).toContain("wechat: david_tw\nwechat: meiching_tw");
	expect(edited).toBe("Met David at Taipei 2026.\n\nwechat: david_tw");
	await expectHistory(keeper, edited);
});

it("withholds David's edited WeChat when either person could own the new handle", async () => {
	const setup = await takenAfterUndo(
		[contact("wechat", "meiching_tw")],
		"",
		(bio) => bio.replace("\nwechat: meiching_tw", "").replace("david_tw", "david_tw88"),
		bothAccounts,
	);
	expect(setup.edited).toBe(`${keeperNote}\n\nwechat: david_tw88`);
	await check("david_tw88", setup);
});

it("keeps an exact account added to David by hand between the Take and deletion", async () => {
	const { keeper, edited } = await takenAfterUndo(
		[contact("wechat", "meiching_tw")],
		"",
		(bio) => bio.replace("meiching_tw", "david_tw"),
		{ addToKeeper: contact("wechat", "david_tw") },
	);
	expect(edited).toBe(`${keeperNote}\n\nwechat: david_tw`);
	await expectHistory(keeper, edited);
});

it("withholds a labelled account after Google changes the handle and prefix casing", async () => {
	const setup = await takenAfterUndo(
		[contact("telegram", "meiching_tw", { label: "Clinic" })],
		"",
		(bio) => bio.replace("telegram (Clinic): meiching_tw", "Telegram (clinic)： new_handle"),
	);
	expect(setup.edited).toContain("Telegram (clinic)： new_handle");
	await check("new_handle", setup);
});

it("clears a labelled account from an earlier Review comparison and keeps the unrelated second Take", async () => {
	const replacement = "Ordered two crates in May.";
	const { keeper, merged } = await takenAfterUndo(
		[contact("telegram", "meiching_tw", { label: "Clinic" })],
		"",
		(bio) => bio.replace("meiching_tw", "new_handle"),
		{ secondTake: replacement },
	);
	expect(merged).toContain("telegram (Clinic): meiching_tw");
	expect(await reviewText()).not.toContain("new_handle");
	await expectHistory(keeper, replacement);
});

it("clears an edited role summary even when Google removes the employer heading", async () => {
	const setup = await takenAfterUndo(
		[],
		"",
		(bio) => {
			expect(bio).toContain("Clinic Director");
			return `${keeperNote}\n\n${bio
				.split("\n")
				.find((line) => line.includes("Clinic Director"))
				?.replace("Director", "Manager")}`;
		},
		{
			keeper: { identities: [identity({ latin: "North" }, [{ latin: "Buyer" }])] },
			source: { identities: [identity({ latin: "South" }, [{ latin: "Clinic Director" }])] },
		},
	);
	expect(setup.edited).toContain("Clinic Manager");
	await check("Clinic Manager", setup);
});

it("recognizes words from a remark filled into an existing role without its label", async () => {
	const setup = await takenAfterUndo([], "", () => "Evening rounds only.", {
		keeper: { identities: [identity({ latin: "North" }, [])] },
		source: { identities: [identity({ latin: "North" }, [], { note: "Morning rounds only." })] },
	});
	expect(setup.merged).toContain("Morning rounds only.");
	await check("Evening rounds", setup);
});

it("withholds a reworded remark from a whole role without its heading or dates", async () => {
	const setup = await takenAfterUndo([], "", () => "Evening rounds.", {
		keeper: { identities: [identity({ latin: "North" }, [])] },
		source: {
			identities: [
				identity({ latin: "South" }, [{ latin: "Director" }], {
					isCurrent: false,
					startDate: "2022-04-01",
					endDate: "2025-08-31",
					note: "Morning rounds.",
				}),
			],
		},
	});
	expect(setup.merged).toContain(
		"過去身份: South\n  過去職稱: Director\n  期間: 2022-04-01 至 2025-08-31\n  備註: Morning rounds.",
	);
	await check("Evening rounds", setup);
});

it("recognizes a date filled into a shared role after Google drops the period heading", async () => {
	const setup = await takenAfterUndo([], "", () => "Left on 2025-08-31.", {
		keeper: { identities: [identity({ latin: "North" }, [], { isCurrent: false })] },
		source: {
			identities: [
				identity({ latin: "North" }, [], {
					isCurrent: false,
					startDate: "2022-04-01",
					endDate: "2025-08-31",
				}),
			],
		},
	});
	expect(setup.merged).toContain("  期間: 2022-04-01 至 2025-08-31");
	await check("2025-08-31", setup);
});

const sharedRoleTitle = {
	keeper: {
		identities: [identity({ latin: "North" }, []), identity({ latin: "South" }, [])],
	},
	// A moved phone would also make the legacy merge's contacts unknown.
	source: { contacts: [], identities: [identity({ latin: "North" }, [{ latin: "Director" }])] },
};

it("withholds an edited title when the merge recorded only its ID", async () => {
	const setup = await takenAfterUndo([], "", () => "Managing Director", {
		...sharedRoleTitle,
		legacyMerge: true,
	});
	expect(setup.merged).toContain("  職稱: Director");
	await check("Managing Director", setup);
});

it("withholds a replacement title under its heading without the employer line", async () => {
	const setup = await takenAfterUndo([], "", () => "職稱: Consultant", sharedRoleTitle);
	expect(setup.merged).toContain("  職稱: Director");
	await check("Consultant", setup);
});

it("withholds a role remark replaced under the same heading on a shared role", async () => {
	const setup = await takenAfterUndo([], "", (bio) => bio.replace("Surgery", "Consultation"), {
		keeper: { identities: [identity({ latin: "North" }, [])] },
		source: { identities: [identity({ latin: "North" }, [], { note: "Surgery" })] },
	});
	expect(setup.edited).toContain("Consultation");
	await check("Consultation", setup);
});

it("withholds an indented replacement remark without the role heading", async () => {
	const setup = await takenAfterUndo([], "", () => `${keeperNote}\n\n  備註: Consultation`, {
		keeper: { identities: [identity({ latin: "North" }, [])] },
		source: { identities: [identity({ latin: "North" }, [], { note: "Surgery" })] },
	});
	expect(setup.merged).toContain("主要身份: North\n  備註: Surgery");
	await check("Consultation", setup);
});

it("clears surviving words of a follow-up when Google removes its date and label", async () => {
	const setup = await takenAfterUndo([], "", () => "Bring revised forms.", {
		source: { nextFollowupDate: "2027-01-10", nextFollowupNote: "Bring signed forms." },
	});
	expect(setup.merged).toContain("Bring signed forms.");
	await check("revised forms", setup);
});

it("withholds a rewritten follow-up identified only by its note heading", async () => {
	const setup = await takenAfterUndo([], "", () => "聯絡備註: Call tomorrow.", {
		source: { nextFollowupDate: "2027-01-10", nextFollowupNote: "Bring signed forms." },
	});
	expect(setup.merged).toContain("下次聯絡: 2027-01-10\n聯絡備註: Bring signed forms.");
	await check("Call tomorrow", setup);
});

it("withholds a fragment of a transferred card note without its heading", async () => {
	const setup = await takenAfterUndo([], "", () => "Clinic appointment moved.", {
		cardNote: "Clinic appointment confirmed.",
	});
	expect(setup.merged).toContain("Clinic appointment confirmed.");
	await check("Clinic appointment", setup);
});

it("receives the same edited WeChat without a question and sends only David's note", async () => {
	const { ctx, keeper, name, edited, biography } = await takenAfterUndo(
		[contact("wechat", "meiching_clinic")],
		"",
		(bio) => bio.replace("meiching_clinic", "meiching_clinic88"),
	);
	await expectMarker(keeper);
	fixture().control.google.edit(name, {
		biographies: [{ value: edited, contentType: "TEXT_PLAIN" }],
	});
	expect(await sync("receive")).toMatchObject({ changed: 0 });
	expect(
		await ctx.db.selectFrom("review_item").select("id").where("status", "=", "open").execute(),
	).toEqual([]);
	expect(await reviewText()).not.toContain("meiching_clinic");
	expect((await link(keeper)).baseline_json).not.toContain("meiching_clinic");
	expect(biography()).toBe(edited);
	expect(await sync("send")).toMatchObject({ updated: 1, conflicts: 0 });
	expect(biography()).toBe(keeperNote);
});

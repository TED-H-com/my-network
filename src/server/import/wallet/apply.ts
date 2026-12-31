import { setImmediate } from "node:timers/promises";
import { z } from "zod";
import type { ServerEvent } from "../../../shared/api.ts";
import { isEmptyBilingual, matchKey } from "../../../shared/bilingual.ts";
import { emptyRelationship } from "../../../shared/confirm.ts";
import { AppError, badRequest } from "../../../shared/errors.ts";
import type { CardDraft } from "../../../shared/extraction.ts";
import {
	decisionSchema,
	WALLET_EXAMPLES,
	type WalletDecision,
	type WalletFailure,
} from "../../../shared/wallet.ts";
import type { AppContext } from "../../context.ts";
import type { Queryable } from "../../db/schema.ts";
import { readTransaction, writeTransaction } from "../../db/util.ts";
import { cardIdOfClientKey, createCardWithDraft } from "../../domain/cards.ts";
import { confirmCard } from "../../domain/confirm.ts";
import { chooseOrganizations, previewInSnapshot, saveImportContact } from "../../domain/import.ts";
import { importTags } from "../../domain/import-people.ts";
import { snapshotPersonEdit } from "../../domain/people-read.ts";
import { applyPersonEdit } from "../../domain/person-edit.ts";
import { readSetting } from "../../domain/settings.ts";
import { createEventBus } from "../../events.ts";
import { newContact, roleHistory } from "../draft.ts";
import { WALLET } from "./limits.ts";
import { suggested, type WalletRow, type WalletSource } from "./preview.ts";

const requestSchema = z.strictObject({
	rest: z.enum(["skip", "suggested"]),
	decisions: z.array(z.unknown()),
	retryRun: z.int().positive().optional(),
});
export function checkWalletRequest(file: WalletSource, input: unknown) {
	if (file.requiresNoteChoice)
		throw new AppError("conflict", "Choose how to handle long notes before importing", {
			details: { reason: "wallet_note_choice" },
		});
	const request = requestSchema.safeParse(input);
	if (!request.success) throw badRequest("Send rest and decisions", { reason: "wallet_request" });
	const { rest, decisions } = request.data;
	if (decisions.length > WALLET.cards)
		throw badRequest("Too many decisions", {
			reason: "wallet_decisions",
			limit: WALLET.cards,
			size: decisions.length,
		});
	const checked = new Map<number, WalletDecision>();
	for (const raw of decisions) {
		const parsed = decisionSchema.safeParse(raw);
		if (!parsed.success) {
			const index = z.object({ position: z.number() }).safeParse(raw).data?.position ?? null;
			throw badRequest("Invalid wallet decision", { reason: "wallet_decision", position: index });
		}
		const decision = parsed.data;
		const { position, action } = decision;
		const row = file.rows[position - 1];
		function refuse(reason: string): never {
			throw badRequest("Invalid decision for this row", { reason, position });
		}
		if (!row || checked.has(position)) refuse("wallet_decision_position");
		if (row.contactOnly) {
			if (action === "draft") refuse("wallet_contact_draft");
		} else {
			if (action === "merge") refuse("wallet_card_merge");
			if (action === "new" && decision.organizationIds) refuse("wallet_card_organizations");
			if (action === "new" && row.canImport && !row.hasSubstance) refuse("wallet_empty_card");
		}
		checked.set(position, decision);
	}
	return { rest, decisions: checked, retryRun: request.data.retryRun };
}

type State = "idle" | "running" | "cancelling" | "done" | "cancelled";
const messages = {
	unsaved: "Could not import this row",
	draft: "Card saved but confirmation failed",
	confirmed: "Contact saved but name parts could not be imported",
};
export function walletStatus(total: number, state: State = "idle", run = 0) {
	return {
		run,
		state,
		total,
		processed: 0,
		counts: {
			cardsWithContact: 0,
			cardsWaiting: 0,
			contactsCreated: 0,
			contactsMerged: 0,
			skipped: { decision: 0, already_here: 0, deleted: 0, blocked: 0, long_note: 0 },
			undecided: 0,
			failed: 0,
		},
		waiting: [] as { position: number; cardId: string }[],
		undecided: [] as { position: number }[],
		failed: [] as WalletFailure[],
	};
}
export type WalletStatus = ReturnType<typeof walletStatus>;

export function statusPage(status: WalletStatus, offset = 0) {
	const end = offset + WALLET_EXAMPLES;
	return {
		...status,
		unsaved: status.failed.filter((row) => row.step === "unsaved").length,
		failureOffset: offset,
		nextFailureCursor: end < status.failed.length ? String(end) : null,
		failed: status.failed.slice(offset, end),
	};
}

function importedContact(row: WalletRow) {
	const contact = newContact(row.position);
	contact.familyName = row.familyName;
	contact.givenName = row.givenName;
	// Organization choices mutate the contact. Keep the staged draft reusable.
	// Tags go by name alone, so the save reuses a stored tag of any category.
	contact.draft = { ...structuredClone(row.draft), tags: [] };
	contact.roles = row.draft.identities.map(roleHistory);
	contact.note = row.note;
	contact.tags = row.draft.tags.map((tag) => tag.name);
	return contact;
}

/** A card draft names a category. Point each tag at the stored tag a contact row would reuse. */
async function withStoredTags(db: Queryable, draft: CardDraft): Promise<CardDraft> {
	const stored = await importTags(
		db,
		draft.tags.map((tag) => tag.name),
	);
	const tags = new Map<string, CardDraft["tags"][number]>();
	for (const tag of draft.tags) {
		const match = stored.get(matchKey(tag.name));
		const known = match ? { ...tag, name: match.name, category: match.category } : tag;
		const key = `${known.category}\n${matchKey(known.name)}`;
		if (!tags.has(key)) tags.set(key, known);
	}
	return { ...draft, tags: [...tags.values()] };
}

async function decide(ctx: AppContext, row: WalletRow) {
	return readTransaction(ctx.db, async (db) => {
		const [match] = await previewInSnapshot(db, [importedContact(row)]);
		return suggested(row, !!match?.candidates.length);
	});
}

type Checked = ReturnType<typeof checkWalletRequest>;
async function applyRow(
	ctx: AppContext,
	file: WalletSource,
	request: Checked,
	row: WalletRow,
	actor: string,
	status: WalletStatus,
) {
	const { counts, waiting, undecided, failed } = status;
	const { position } = row;
	function skip(reason: keyof typeof counts.skipped) {
		counts.skipped[reason]++;
	}
	let cardId: string | undefined;
	let step: WalletFailure["step"] = "unsaved";
	try {
		if (row.skip) return skip("long_note");
		if (!row.canImport) return skip("blocked");
		if (!row.contactOnly && (await cardIdOfClientKey(ctx.db, row.identity)))
			return skip("already_here");
		const explicit = request.decisions.get(position);
		const action = explicit?.action ?? (request.rest === "skip" ? "skip" : await decide(ctx, row));
		if (action === "skip") return skip("decision");
		if (action === "undecided") {
			if (undecided.length < WALLET_EXAMPLES) undecided.push({ position });
			counts.undecided++;
			return;
		}
		if (row.contactOnly) {
			const contact = importedContact(row);
			if (explicit?.action === "new" || explicit?.action === "merge")
				chooseOrganizations(contact, explicit);
			const target = explicit?.action === "merge" ? explicit.personId : null;
			const result = await writeTransaction(ctx.db, async (tx) =>
				saveImportContact(
					tx,
					contact,
					target,
					actor,
					await readSetting(tx, "preferences"),
					ctx.now(),
					ctx.config.timeZone,
				),
			);
			ctx.events.publish({ type: "person", personId: result.personId });
			if (result.created) counts.contactsCreated++;
			else counts.contactsMerged++;
			return;
		}
		const relationship = { ...emptyRelationship(), note: row.note, receivedDate: row.receivedDate };
		const draft = await withStoredTags(ctx.db, row.draft);
		const card = await createCardWithDraft(
			ctx,
			{
				...(await file.cardPictures(position)),
				clientKey: row.identity,
				draft,
				relationship,
				creationFacts: { walletContentDigest: row.content },
			},
			actor,
		);
		if (!card.created) return skip("already_here");
		cardId = card.id;
		step = "draft";
		if (action === "draft") {
			if (waiting.length < WALLET_EXAMPLES) waiting.push({ position, cardId });
			counts.cardsWaiting++;
			return;
		}
		const confirmed = await confirmCard(
			ctx,
			cardId,
			{
				personId: null,
				baseUpdatedAt: null,
				isSelf: false,
				faceIds: [],
				draft,
				relationship,
			},
			actor,
		);
		step = "confirmed";
		// A wallet "new" with a picture creates a person through confirmation.
		// Keep the import-only fields out of the card and any later confirmations.
		if (!isEmptyBilingual(row.familyName)) {
			await writeTransaction(ctx.db, async (tx) => {
				const edit = await snapshotPersonEdit(tx, confirmed.personId);
				if (!edit || !isEmptyBilingual(edit.familyName) || !isEmptyBilingual(edit.givenName))
					throw new AppError("conflict", "Contact changed during wallet import");
				await applyPersonEdit(
					tx,
					ctx.now().toISOString(),
					confirmed.personId,
					{ ...edit, familyName: row.familyName, givenName: row.givenName },
					{
						actor,
						action: "import",
						defaultRegion: (await readSetting(tx, "preferences")).defaultRegion,
					},
				);
			});
		}
		ctx.events.publish({ type: "person", personId: confirmed.personId });
		counts.cardsWithContact++;
	} catch (error) {
		const app = error instanceof AppError ? error : null;
		const reason = app?.details?.reason;
		if (reason === "capture_deleted" && step === "unsaved") return skip("deleted");
		if (!app) ctx.log.error("Could not import wallet row", { position });
		counts.failed++;
		// At most one per staged row. Keep only known codes, never exception or source text.
		failed.push({
			position,
			step,
			reason:
				reason === "wallet_picture_changed" || reason === "organization_missing"
					? reason
					: (app?.code ?? "internal"),
			message: messages[step],
			...(cardId ? { cardId } : {}),
		});
	}
}

/**
 * Fills in the caller's status, the one object that describes the run from its first moment.
 * Hold only the last invalidation of each kind, never a queue of all events.
 */
export async function applyWallet(
	ctx: AppContext,
	file: WalletSource,
	request: Checked,
	actor: string,
	signal: AbortSignal,
	status: WalletStatus,
) {
	const events = createEventBus();
	const pending = new Map<string, ServerEvent>();
	events.subscribe((event) => pending.set(event.type, event));
	function flush() {
		for (const event of pending.values()) ctx.events.publish(event);
		pending.clear();
	}
	const local = { ...ctx, events };
	for (const row of file.rows) {
		await setImmediate();
		if (signal.aborted) break;
		await applyRow(local, file, request, row, actor, status);
		status.processed++;
		if (status.processed % 100 === 0) flush();
	}
	flush();
	status.state = signal.aborted ? "cancelled" : "done";
}

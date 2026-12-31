import { setTimeout as delay } from "node:timers/promises";
import type { APIRequestContext, APIResponse } from "@playwright/test";
import type { z } from "zod";
import {
	apiTokenCreatedSchema,
	cardDetailSchema,
	cardSummarySchema,
	dashboardSchema,
	duplicateScanSchema,
	importPreviewSchema,
	importReportSchema,
	photoResultSchema,
	sessionStateSchema,
	tagSuggestionOutcomeSchema,
} from "../../src/shared/api.ts";
import { bilingual, displayText } from "../../src/shared/bilingual.ts";
import {
	type ConfirmRequest,
	confirmPreviewSchema,
	confirmResultSchema,
} from "../../src/shared/confirm.ts";
import { editFromDetail, emptyPersonEdit, type PersonEdit } from "../../src/shared/edit.ts";
import { AppError } from "../../src/shared/errors.ts";
import { addDays } from "../../src/shared/ids.ts";
import { personDetailSchema } from "../../src/shared/model.ts";
import type { E2EServer } from "../../test/e2e/support/server.ts";
import { renderCard } from "./cards.ts";
import { buildPortraits, type Portrait } from "./faces.ts";
import { network, type SeedCard } from "./network.ts";

async function response<T>(request: Promise<APIResponse>, schema: z.ZodType<T>): Promise<T> {
	const res = await request;
	if (!res.ok())
		throw new AppError("internal", `${res.url()} returned ${res.status()} ${await res.text()}`);
	return schema.parse(await res.json());
}

function photoFile(portrait: Portrait) {
	return { name: "portrait.png", mimeType: "image/png", buffer: portrait.bytes };
}

async function upload(
	api: APIRequestContext,
	server: E2EServer,
	card: SeedCard,
	portrait?: Portrait,
) {
	const { front, back } = await renderCard(card);
	server.mock.control.enqueue({ value: card.reading });
	const { id } = await response(
		api.post("/api/cards", {
			multipart: {
				front: { name: "front.jpg", mimeType: "image/jpeg", buffer: front },
				...(back ? { back: { name: "back.jpg", mimeType: "image/jpeg", buffer: back } } : {}),
				...(portrait ? { portrait: photoFile(portrait) } : {}),
				relationship: JSON.stringify(card.relationship),
			},
		}),
		cardSummarySchema,
	);
	// Wait for this reading before queueing another. Jobs and HTTP uploads need not finish in order.
	const deadline = Date.now() + 60000;
	while (Date.now() < deadline) {
		const detail = await response(api.get(`/api/cards/${id}`), cardDetailSchema);
		if (
			detail.processStatus === "failed" ||
			["failed", "skipped"].includes(detail.extractionStatus)
		)
			throw new AppError(
				"internal",
				`Reading ${id} failed ${detail.processError} ${detail.extractionError}`,
			);
		if (detail.processStatus === "ready" && detail.extractionStatus === "done") {
			const image = detail.images.find((i) => i.side === "front");
			if (card.desk && (!image?.croppedSha || image.cropMethod === "full-frame"))
				throw new AppError("internal", `Missing automatic crop on ${id}`);
			if (displayText(detail.name) !== displayText(card.reading.person.name))
				throw new AppError("internal", `Wrong reading for ${id}`);
			return detail;
		}
		await delay(120);
	}
	throw new AppError("upstream_timeout", `Card ${id} was not ready after one minute`);
}

async function importContacts(api: APIRequestContext, vcard: string) {
	const file = { name: "workshop.vcf", mimeType: "text/vcard", buffer: Buffer.from(vcard) };
	const preview = await response(
		api.post("/api/import/preview", { multipart: { file } }),
		importPreviewSchema,
	);
	const decisions = preview.contacts.map(({ position }) => ({ position, action: "new" }));
	const report = await response(
		api.post("/api/import/apply", {
			multipart: {
				file,
				fileSha256: preview.fileSha256,
				encoding: preview.encoding,
				decisions: JSON.stringify(decisions),
			},
		}),
		importReportSchema,
	);
	if (report.created.length !== 3)
		throw new AppError("internal", `Import failed ${JSON.stringify(report.failed)}`);
	return report.created;
}

async function attachPortrait(api: APIRequestContext, id: string, portrait: Portrait) {
	const { photo } = await response(
		api.post(`/api/people/${id}/photos`, { multipart: { photo: photoFile(portrait) } }),
		photoResultSchema,
	);
	// Single-face person uploads are automatically assigned by the product.
	if (photo.faces.length !== 1 || photo.faces[0]?.personId !== id || !photo.faces[0].cropSha)
		throw new AppError("internal", `Missing face for ${id}`);
}

function createPerson(api: APIRequestContext, edit: PersonEdit) {
	return response(
		api.post("/api/people", { data: { edit, baseUpdatedAt: null } }),
		personDetailSchema,
	);
}

function getPerson(api: APIRequestContext, id: string) {
	return response(api.get(`/api/people/${id}`), personDetailSchema);
}

async function importWithDuplicate(api: APIRequestContext, vcard: string) {
	const rows = await importContacts(api, vcard);
	const first = rows.find((r) => r.position === 1);
	if (!first?.personId) throw new AppError("internal", "Missing first vCard");
	const original = await getPerson(api, first.personId);
	const duplicate = emptyPersonEdit();
	duplicate.name = original.name;
	duplicate.contacts = editFromDetail(original).contacts.map((c) => ({ ...c, id: null }));
	await createPerson(api, duplicate);
	const path = "/api/people/duplicates/scan";
	let scan = await response(api.post(path), duplicateScanSchema);
	const { id } = scan;
	const deadline = Date.now() + 60_000;
	while (scan.state === "queued" || scan.state === "running") {
		if (Date.now() >= deadline)
			throw new AppError(
				"upstream_timeout",
				`Duplicate scan ${id} still ${scan.state} after one minute`,
			);
		await delay(120);
		scan = await response(api.get(path, { params: { id } }), duplicateScanSchema);
	}
	if (scan.state !== "done" || scan.opened < 1)
		throw new AppError(
			"internal",
			`Duplicate scan ${id} ended in state ${scan.state} with ${scan.opened} new Review questions`,
		);
	return rows;
}

async function confirmCard(
	api: APIRequestContext,
	server: E2EServer,
	card: SeedCard,
	portrait: Portrait,
	personId: string | null,
) {
	const link = card.design === 1;
	// Leave one capture unassigned until a later profile photo supplies matching evidence.
	const detail = await upload(api, server, card, link || card.design === 7 ? portrait : undefined);
	const path = `/api/cards/${detail.id}`;
	if (link) {
		const face = detail.photos[0]?.faces[0];
		if (
			!face ||
			!personId ||
			!detail.candidates.some((c) => c.personId === personId && c.reasons.includes("face"))
		)
			throw new AppError("internal", "No face suggestion for the second role");
		await api.post(`/api/faces/${face.id}/assign`, {
			data: { personId },
			failOnStatusCode: true,
		});
	}
	const preview = await response(
		api.post(`${path}/preview`, {
			data: { personId, draft: detail.draft, isSelf: false, autoLink: true },
		}),
		confirmPreviewSchema,
	);
	const data: ConfirmRequest = {
		personId,
		baseUpdatedAt: preview.baseUpdatedAt,
		draft: preview.draft,
		isSelf: false,
		faceIds: [],
		relationship: detail.relationship,
	};
	const result = await response(api.post(`${path}/confirm`, { data }), confirmResultSchema);
	if (!personId) await attachPortrait(api, result.personId, portrait);
	return result.personId;
}

async function updateContact(
	api: APIRequestContext,
	personId: string,
	contact: ReturnType<typeof network>["contacts"][number],
	index: number,
	today: string,
) {
	const stored = await getPerson(api, personId);
	const edit = editFromDetail(stored);
	edit.tags = contact.tags.map((t) => ({ ...t, source: "user" }));
	edit.lastContactedDate = addDays(today, -(index + 4));
	edit.nextFollowupDate = contact.date;
	edit.nextFollowupNote = contact.followup;
	if (index === 0) {
		const primary = edit.identities.find((i) => i.isPrimary);
		if (!primary || edit.identities.length !== 3)
			throw new AppError("internal", "Missing one of three roles");
		primary.titles.push({
			id: null,
			title: bilingual("產品經理", "Product Manager"),
			isCurrent: false,
		});
		edit.note = "負責潮汐計畫。偏好週四下午開會，先以電子郵件分享議程。";
	}
	return response(
		api.put(`/api/people/${personId}`, { data: { baseUpdatedAt: stored.updatedAt, edit } }),
		personDetailSchema,
	);
}

export async function seed(api: APIRequestContext, server: E2EServer) {
	await response(
		api.post("/api/setup", { data: { code: server.setupCode, passphrase: crypto.randomUUID() } }),
		sessionStateSchema,
	);
	const dashboard = () => response(api.get("/api/dashboard"), dashboardSchema);
	const { today } = await dashboard();
	const { contacts, drafts, owner, imported, vcard } = network(36, today);
	const portraits = await buildPortraits(contacts.length + 1);
	const recipes = [];
	const rows = await importWithDuplicate(api, vcard);
	const self = await createPerson(api, owner);
	const ownPortrait = portraits.at(-1);
	const searchPhoto = portraits[0]?.bytes;
	if (!searchPhoto || !ownPortrait || self.identities.length !== 2)
		throw new AppError("internal", "Owner profile incomplete");
	await attachPortrait(api, self.id, ownPortrait);
	recipes.push({ name: displayText(self.name), ...ownPortrait.recipe });
	await response(
		api.post("/api/tokens", { data: { name: "海圖工作室通訊錄", scope: "read" } }),
		apiTokenCreatedSchema,
	);

	const people = [];
	for (const [index, contact] of contacts.entries()) {
		const portrait = portraits[index];
		if (!portrait) throw new AppError("internal", "Missing safe portrait");
		let personId: string | null = null;
		for (const card of contact.cards) {
			const position = imported.findIndex((p) => p.name === card.relationship.introducerText) + 1;
			card.relationship.introducerPersonId =
				rows.find((r) => r.position === position)?.personId ?? null;
			personId = await confirmCard(api, server, card, portrait, personId);
		}
		if (!personId) throw new AppError("internal", "Missing confirmed person");
		const person = await updateContact(api, personId, contact, index, today);
		people.push(person);
		recipes.push({ name: displayText(person.name), ...portrait.recipe });
	}
	const lead = people[0];
	const organization = lead?.identities[0]?.organization;
	const confirmed = lead?.photos.find(
		(p) => p.cardId && p.faces.some((f) => f.personId === lead.id),
	)?.cardId;
	if (!lead || !organization || !confirmed)
		throw new AppError("internal", "Missing confirmed face link");
	let draft = "";
	for (const card of drafts) {
		draft = (await upload(api, server, card, card.design === 11 ? portraits[1] : undefined)).id;
	}
	server.mock.control.enqueue({ value: { tags: [{ category: "expertise", name: "海岸測繪" }] } });
	await response(api.post(`/api/people/${lead.id}/tag-suggestions`), tagSuggestionOutcomeSchema);
	const state = await dashboard();
	const { byKind } = state.review;
	if (
		!draft ||
		state.drafts.count !== 2 ||
		!byKind.face_match ||
		!byKind.field_uncertain ||
		!byKind.duplicate_person ||
		!byKind.tag_suggestion ||
		state.counts.peopleWithFace < contacts.length
	)
		throw new AppError(
			"internal",
			`Incomplete seed ${JSON.stringify({ counts: state.counts, review: byKind })}`,
		);
	process.stdout.write(
		`Seeded ${JSON.stringify(state.counts)}. Review ${JSON.stringify(byKind)}\n`,
	);
	return {
		recipes,
		ids: { person: lead.id, organization: organization.id, confirmed, draft },
		searchPhoto,
	};
}

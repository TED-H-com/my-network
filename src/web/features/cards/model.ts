import {
	CARD_FILTERS,
	type CardDetail,
	type CardImage,
	type CardSummary,
	type CardsQuery,
} from "../../../shared/api.ts";
import { bilingual } from "../../../shared/bilingual.ts";
import { personEditSchema, ROLE_LIMITS, tagInputName } from "../../../shared/edit.ts";
import {
	type CardDraft,
	CHECK_REASONS,
	type DraftIdentity,
	type UncertainField,
} from "../../../shared/extraction.ts";
import { isConvexQuad, type Point, type Quad, quadSignedArea } from "../../../shared/geometry.ts";
import {
	checkTaxId,
	cleanTaxId,
	isTaxId,
	printedTaxId,
	taxIdContact,
} from "../../../shared/tax-id.ts";

export function wallFilters(search: string) {
	const params = new URLSearchParams(search);
	const q = params.get("q")?.trim() ?? "";
	const status = CARD_FILTERS.find((value) => value === params.get("status"));
	return { status: status ?? (q ? ("active" as const) : undefined), q };
}

function wallQuery(status: CardsQuery["status"] | undefined, q: string) {
	const params = new URLSearchParams();
	if (status) params.set("status", status);
	if (q) params.set("q", q);
	return params.size ? `?${params}` : "";
}

export function wallUrl(status: CardsQuery["status"] | undefined, q = "") {
	return `/cards${wallQuery(status === "active" ? undefined : status, q)}`;
}

export function wallCardUrl(id: string, status: CardsQuery["status"], q = "") {
	return `/cards/${id}${wallQuery(status, q)}`;
}

export function cardStatus(
	card: Pick<CardSummary, "status" | "processStatus" | "extractionStatus">,
) {
	if (card.status !== "draft") return card.status;
	if (card.processStatus === "failed" || card.extractionStatus === "failed") return "failed";
	if (card.processStatus !== "ready" || card.extractionStatus === "running") return "processing";
	if (card.extractionStatus === "pending" || card.extractionStatus === "skipped") return "waiting";
	return "draft";
}

export function newRole(isPrimary: boolean): DraftIdentity {
	return {
		organization: bilingual(),
		organizationKind: "other",
		department: bilingual(),
		titles: [bilingual()],
		contacts: [],
		isPrimary,
		identityId: null,
		organizationId: null,
		historyDecision: null,
	};
}

export function forMatch(draft: CardDraft): CardDraft {
	// Clear the previous holder’s role links, keeping the saved organisation selection.
	return {
		...draft,
		identities: draft.identities.map((role) => ({
			...role,
			identityId: null,
			historyDecision: null,
		})),
	};
}

export function editChanged(
	base: Pick<CardDetail, "status" | "draft" | "relationship">,
	current: Pick<CardDetail, "status" | "draft" | "relationship">,
	field: "draft" | "relationship",
	value?: CardDetail["draft" | "relationship"],
) {
	// Only drafts become read-only on confirmation or archive. A live update can
	// also be the acknowledgement of our own save, before its response arrives.
	if (field === "draft" && base.status !== current.status) return true;
	const stored = JSON.stringify(current[field]);
	return stored !== JSON.stringify(base[field]) && stored !== JSON.stringify(value);
}

// Remove only the deleted row's marks and keep later marks attached to their printed values.
export function shiftMarks(marks: UncertainField[], list: string, index: number) {
	const prefix = `${list}[`;
	return marks.flatMap((mark) => {
		const path = mark.path.replace(/^suggestedTags\[/, "tags[");
		if (!path.startsWith(prefix)) return [mark];
		const end = path.indexOf("]", prefix.length);
		const n = Number(path.slice(prefix.length, end));
		if (end === -1 || !Number.isInteger(n) || n < index) return [mark];
		return n === index ? [] : [{ ...mark, path: prefix + (n - 1) + path.slice(end) }];
	});
}

export function markTaxId(draft: CardDraft, path: string, value: string) {
	const reason = CHECK_REASONS.invalidTaxId;
	draft.uncertain = draft.uncertain.filter((m) => m.path !== path || m.reason !== reason);
	if (
		value &&
		checkTaxId(cleanTaxId(value)) !== "ok" &&
		!draft.uncertain.some((m) => m.path === path)
	)
		draft.uncertain.push({ path, reason });
}

/** Reuse a blank field. A move never overwrites the number already on a role. */
export function taxIdSlot(role: DraftIdentity) {
	const i = role.contacts.findIndex(isTaxId);
	const existing = role.contacts[i];
	if (existing) return existing.value || existing.valueLatin || existing.extension ? undefined : i;
	return role.contacts.length < ROLE_LIMITS.contacts ? role.contacts.length : undefined;
}

export function moveTaxId(draft: CardDraft, line: number, roleIndex: number) {
	const role = draft.identities[roleIndex];
	const digits = printedTaxId(draft.otherText[line] ?? "");
	if (!role || !digits) return;
	const slot = taxIdSlot(role);
	if (slot === undefined) return;
	const target = `identities[${roleIndex}].contacts[${slot}].value`;
	const source = `otherText[${line}]`;
	role.contacts[slot] = taxIdContact(digits);
	draft.otherText.splice(line, 1);
	draft.uncertain = shiftMarks(
		draft.uncertain.map((mark) => (mark.path === source ? { ...mark, path: target } : mark)),
		"otherText",
		line,
	);
	markTaxId(draft, target, digits);
}

export function moveCorner(
	quad: Quad,
	index: number,
	point: Point,
	image: Pick<CardImage, "width" | "height">,
): Quad {
	const next: Quad = [...quad];
	next[index] = {
		x: Math.min(image.width, Math.max(0, Math.round(point.x))),
		y: Math.min(image.height, Math.max(0, Math.round(point.y))),
	};
	return isConvexQuad(next) && quadSignedArea(next) >= 400 ? next : quad;
}

export function canPreview(draft: CardDraft) {
	const text = personEditSchema.shape.name;
	return (
		text.safeParse(draft.person.name).success &&
		draft.identities.every(
			(role) =>
				text.safeParse(role.organization).success &&
				text.safeParse(role.department).success &&
				role.titles.every((title) => text.safeParse(title).success),
		) &&
		draft.tags.every((tag) => tagInputName.safeParse(tag.name).success)
	);
}

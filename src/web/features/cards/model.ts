import {
	CARD_FILTERS,
	type CardDetail,
	type CardImage,
	type CardSummary,
	type CardsQuery,
} from "../../../shared/api.ts";
import { bilingual } from "../../../shared/bilingual.ts";
import { personEditSchema, tagEditSchema } from "../../../shared/edit.ts";
import type { CardDraft, DraftIdentity, UncertainField } from "../../../shared/extraction.ts";
import { isConvexQuad, type Point, type Quad, quadSignedArea } from "../../../shared/geometry.ts";

export function wallStatus(search: string) {
	const status = new URLSearchParams(search).get("status");
	return CARD_FILTERS.find((value) => value === status);
}

export function wallUrl(status: CardsQuery["status"] | undefined) {
	return status && status !== "active" ? `/cards?status=${status}` : "/cards";
}

export function wallCardUrl(id: string, status: CardsQuery["status"]) {
	return `/cards/${id}?status=${status}`;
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
		draft.tags.every((tag) => tagEditSchema.shape.name.safeParse(tag.name).success)
	);
}

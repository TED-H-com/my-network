import { expect, it } from "vitest";
import { emptyRelationship } from "../../../shared/confirm.ts";
import { emptyDraft } from "../../../shared/extraction.ts";
import { fullFrameQuad } from "../../../shared/geometry.ts";
import {
	canPreview,
	cardStatus,
	editChanged,
	forMatch,
	moveCorner,
	newRole,
	shiftMarks,
} from "./model.ts";

it("distinguishes work in progress, unread, failed and final cards", () => {
	const base = { status: "draft", processStatus: "ready", extractionStatus: "done" } as const;
	expect(cardStatus(base)).toBe("draft");
	expect(cardStatus({ ...base, processStatus: "queued" })).toBe("processing");
	expect(cardStatus({ ...base, extractionStatus: "running" })).toBe("processing");
	expect(cardStatus({ ...base, extractionStatus: "skipped" })).toBe("waiting");
	expect(cardStatus({ ...base, extractionStatus: "pending" })).toBe("waiting");
	expect(cardStatus({ ...base, processStatus: "failed" })).toBe("failed");
	expect(cardStatus({ ...base, extractionStatus: "failed" })).toBe("failed");
	expect(cardStatus({ ...base, status: "confirmed" })).toBe("confirmed");
	expect(cardStatus({ ...base, status: "archived" })).toBe("archived");
});

it("starts detached matches with no stale links, preserving edits", () => {
	const original = emptyDraft();
	const role = newRole(true);
	role.identityId = "old";
	role.organizationId = "saved";
	role.historyDecision = "keep_all";
	role.organization.local = "測試";
	original.identities.push(role);
	const next = forMatch(original);
	expect(next.identities[0]).toEqual({
		...newRole(true),
		organization: role.organization,
		organizationId: "saved",
	});
	expect(role.identityId).toBe("old");
});

it("keeps the right uncertainty marks when nested fields are removed", () => {
	const marks = [
		"person.name.local",
		"identities[0].titles[1].local",
		"identities[0].titles[2].latin",
		"identities[1].titles[1].latin",
		"suggestedTags[2].name",
	].map((path) => ({ path, reason: "unclear" }));
	const next = shiftMarks(marks, "identities[0].titles", 1);
	expect(next.map((item) => item.path)).toEqual([
		"person.name.local",
		"identities[0].titles[1].latin",
		"identities[1].titles[1].latin",
		"suggestedTags[2].name",
	]);
	expect(shiftMarks(next, "identities", 0)[1]?.path).toBe("identities[0].titles[1].latin");
	expect(shiftMarks(next, "tags", 1).at(-1)?.path).toBe("tags[1].name");
});

it("rejects inverted outlines and clamps valid corners to stored pixels", () => {
	const image = { width: 800, height: 600 };
	const quad = fullFrameQuad(800, 600);
	expect(moveCorner(quad, 0, { x: 799, y: 599 }, image)).toBe(quad);
	expect(moveCorner(quad, 1, { x: 999, y: 11.9 }, image)[1]).toEqual({ x: 800, y: 12 });
	expect(quad[1]).toEqual({ x: 800, y: 0 });
});

it("compares only the edited section and lifecycle state", () => {
	const base = { status: "draft" as const, draft: emptyDraft(), relationship: emptyRelationship() };
	const latest = { ...base, relationship: { ...base.relationship, note: "new" } };
	expect(editChanged(base, latest, "draft")).toBe(false);
	expect(editChanged(base, latest, "relationship")).toBe(true);
	expect(editChanged(base, latest, "relationship", latest.relationship)).toBe(false);
	expect(editChanged(base, { ...base, status: "confirmed" }, "relationship")).toBe(false);
	const nextDraft = { ...base.draft, otherText: ["changed"] };
	expect(editChanged(base, { ...base, draft: nextDraft }, "draft", nextDraft)).toBe(false);
	expect(editChanged(base, { ...base, status: "confirmed" }, "draft")).toBe(true);
});

it("flags invalid tags and bilingual text that would not fit a preview", () => {
	const draft = emptyDraft();
	const role = newRole(true);
	draft.identities.push(role);
	expect(canPreview(draft)).toBe(true);
	role.department.latin = "a".repeat(501);
	expect(canPreview(draft)).toBe(false);
	role.department.latin = "";
	draft.tags.push({ name: " ", category: "custom" });
	expect(canPreview(draft)).toBe(false);
});

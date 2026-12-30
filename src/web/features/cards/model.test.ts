import { expect, it } from "vitest";
import { emptyRelationship } from "../../../shared/confirm.ts";
import { emptyDraft } from "../../../shared/extraction.ts";
import { fullFrameQuad } from "../../../shared/geometry.ts";
import {
	canPreview,
	cardStatus,
	editChanged,
	forMatch,
	markTaxId,
	moveCorner,
	moveTaxId,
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

it("moves labelled print and its uncertainty into a blank role field and shifts later paths", () => {
	const draft = emptyDraft();
	const role = newRole(true);
	draft.identities = [newRole(false), role];
	const blank = {
		kind: "other" as const,
		label: "統一編號",
		value: "",
		valueLatin: "",
		extension: "",
	};
	role.contacts = [blank];
	draft.otherText = ["統編：０４５９-５２５７", "Sky", "統編10458575"];
	draft.uncertain = [
		{ path: "otherText[0]", reason: "Blur" },
		{ path: "otherText[1]", reason: "Fold" },
	];
	moveTaxId(draft, 0, 1);
	expect(role.contacts).toEqual([{ ...blank, value: "04595257" }]);
	expect(draft.uncertain).toEqual([
		{ path: "identities[1].contacts[0].value", reason: "Blur" },
		{ path: "otherText[0]", reason: "Fold" },
	]);
	moveTaxId(draft, 1, 1);
	moveTaxId(draft, 0, 0);
	expect(draft.otherText).toEqual(["Sky", "統編10458575"]);
	expect(role.contacts[0]?.value).toBe("04595257");
});
it("leaves an emptied tax ID unmarked and a value the reading already doubts with its one mark", () => {
	const draft = emptyDraft();
	const path = "identities[0].contacts[0].value";
	markTaxId(draft, path, "04595253");
	expect(draft.uncertain).toEqual([{ path, reason: "@invalid_tax_id" }]);
	// The owner cleared the field: nothing is left to check.
	markTaxId(draft, path, "");
	expect(draft.uncertain).toEqual([]);
	// As on the server, a value carries one doubt. The reading's own stays through the edits.
	const doubt = { path, reason: "The last digit is smudged." };
	draft.uncertain = [doubt];
	markTaxId(draft, path, "04595253");
	expect(draft.uncertain).toEqual([doubt]);
	markTaxId(draft, path, "04595257");
	expect(draft.uncertain).toEqual([doubt]);
});
it("marks a moved bad number until corrected and refuses an extra detail at 100", () => {
	const draft = emptyDraft();
	const role = newRole(true);
	draft.identities = [role];
	role.contacts = Array.from({ length: 99 }, () => ({
		kind: "other",
		label: "Desk",
		value: "West",
		valueLatin: "",
		extension: "",
	}));
	draft.otherText = ["統編 04595253"];
	moveTaxId(draft, 0, 0);
	const path = "identities[0].contacts[99].value";
	expect(role.contacts).toHaveLength(100);
	expect(draft.uncertain).toEqual([{ path, reason: "@invalid_tax_id" }]);
	markTaxId(draft, path, "04595257");
	expect(draft.uncertain).toEqual([]);
	const last = role.contacts[99];
	if (last) last.label = "Desk";
	draft.otherText = ["統編 04595257"];
	moveTaxId(draft, 0, 0);
	expect(role.contacts).toHaveLength(100);
	expect(draft.otherText).toEqual(["統編 04595257"]);
});

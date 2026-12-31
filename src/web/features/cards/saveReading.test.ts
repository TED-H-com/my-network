import { afterEach, expect, it, vi } from "vitest";
import type { ComparisonItem } from "../../../shared/api.ts";
import { bilingual } from "../../../shared/bilingual.ts";
import { editFromDetail, emptyPersonEdit } from "../../../shared/edit.ts";
import type { Identity } from "../../../shared/model.ts";
import { peopleApi } from "../../data/people.ts";
import { saveReading } from "./saveReading.ts";

const confirmed: ComparisonItem = {
	cardId: "card",
	status: "done",
	personId: "person",
	baseUpdatedAt: "before",
	identityIds: [],
};
/** What the people API hands back: the parsed record, name parts included. */
type Detail = Awaited<ReturnType<typeof peopleApi.person>>;
const original: Detail = {
	...emptyPersonEdit(),
	name: { local: "甲", latin: "Ink" },
	id: "person",
	updatedAt: "before",
	status: "active",
	cards: [],
	contacts: [],
	identities: [],
	tags: [],
	photos: [],
	faces: [],
	avatarSha: null,
	createdAt: "created",
};
const selected = [{ path: "person.name.latin", saved: "Ink", read: "Quill" }];

afterEach(() => {
	vi.restoreAllMocks();
});
it("requires each version field before loading the confirmed record", async () => {
	const get = vi.spyOn(peopleApi, "person").mockResolvedValue(original);
	for (const key of ["personId", "identityIds", "baseUpdatedAt"] as const) {
		const item = { ...confirmed };
		delete item[key];
		await expect(saveReading(item, selected)).rejects.toMatchObject({ code: "unexpected_reply" });
	}
	expect(get).not.toHaveBeenCalled();
});
it("sends no PUT for a changed version or an edit over the field limit", async () => {
	const save = vi.spyOn(peopleApi, "save").mockResolvedValue(original);
	vi.spyOn(peopleApi, "person")
		.mockResolvedValueOnce({ ...original, updatedAt: "later" })
		.mockResolvedValue(original);
	await expect(saveReading(confirmed, selected)).rejects.toMatchObject({ code: "conflict" });
	await expect(
		saveReading(confirmed, [{ path: "person.name.latin", read: "a".repeat(501), saved: "Ink" }]),
	).rejects.toMatchObject({ code: "bad_request" });
	expect(save).not.toHaveBeenCalled();
});
it("checks the person version in both directions and never creates a contact", async () => {
	vi.spyOn(peopleApi, "person").mockResolvedValue(original);
	const save = vi.spyOn(peopleApi, "save").mockResolvedValue({ ...original, updatedAt: "after" });
	const undo = await saveReading(confirmed, selected);
	const edit = { ...emptyPersonEdit(), name: original.name };
	expect(save).toHaveBeenCalledWith("person", {
		edit: { ...edit, name: { local: "甲", latin: "Quill" } },
		baseUpdatedAt: "before",
	});
	await undo();
	expect(save).toHaveBeenLastCalledWith("person", { edit, baseUpdatedAt: "after" });
});
it("keeps a replaced current title as a former title, and the undo restores it as it was", async () => {
	const roleId = "01a2c918-0000-7000-8000-000000000001";
	const titleId = "01a2c918-0000-7000-8000-000000000002";
	const role: Identity = {
		id: roleId,
		organization: null,
		department: bilingual(),
		isPrimary: true,
		isCurrent: true,
		startDate: null,
		endDate: null,
		note: "",
		titles: [
			{ id: titleId, title: bilingual("經理", "Manager"), isCurrent: true, sourceCardId: "card" },
		],
		contacts: [],
		cardIds: ["card"],
	};
	const detail = { ...original, identities: [role] };
	vi.spyOn(peopleApi, "person").mockResolvedValue(detail);
	const save = vi.spyOn(peopleApi, "save").mockResolvedValue({ ...detail, updatedAt: "after" });
	const undo = await saveReading({ ...confirmed, identityIds: [roleId] }, [
		{ path: "identities[0].titles[0].latin", saved: "Manager", read: "Director" },
	]);
	const before = editFromDetail(detail);
	expect(save).toHaveBeenCalledWith("person", {
		edit: {
			...before,
			identities: [
				{
					...before.identities[0],
					titles: [
						{ id: null, title: bilingual("經理", "Director"), isCurrent: true },
						{ id: titleId, title: bilingual("經理", "Manager"), isCurrent: false },
					],
				},
			],
		},
		baseUpdatedAt: "before",
	});
	await undo();
	expect(save).toHaveBeenLastCalledWith("person", { edit: before, baseUpdatedAt: "after" });
});

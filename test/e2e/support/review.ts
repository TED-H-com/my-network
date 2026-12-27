import { emptyRelationship } from "../../../src/shared/confirm.ts";
import { emptyDraft, emptyExtraction } from "../../../src/shared/extraction.ts";
import { renderTestCard } from "../../helpers/images.ts";
import { expect, type Installation } from "./fixtures.ts";

export async function uncertainName({ api, mock }: Installation): Promise<string> {
	const extraction = emptyExtraction();
	extraction.person.name.local = "測式甲";
	extraction.uncertain = [{ path: "person.name.local", reason: "字跡模糊" }];
	mock.control.enqueue({ value: extraction });
	const { id } = await (
		await api.post("/api/cards", {
			multipart: {
				front: { name: "card.jpg", mimeType: "image/jpeg", buffer: await renderTestCard() },
			},
		})
	).json();
	await expect
		.poll(async () => (await (await api.get(`/api/cards/${id}`)).json()).extractionStatus)
		.toBe("done");
	const draft = emptyDraft();
	draft.person.name = extraction.person.name;
	draft.uncertain = extraction.uncertain;
	const { personId } = await (
		await api.post(`/api/cards/${id}/confirm`, {
			data: {
				draft,
				relationship: emptyRelationship(),
				isSelf: false,
				personId: null,
				baseUpdatedAt: null,
				faceIds: [],
			},
		})
	).json();
	return personId;
}

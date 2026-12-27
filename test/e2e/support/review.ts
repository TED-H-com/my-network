import { emptyRelationship } from "../../../src/shared/confirm.ts";
import { draftFromExtraction, emptyExtraction } from "../../../src/shared/extraction.ts";
import { renderTestCard } from "../../helpers/images.ts";
import { contact } from "../../helpers/people.ts";
import { expect, type Installation } from "./fixtures.ts";

export async function uncertainName(
	{ api, mock }: Installation,
	{ local = "測式甲", nickname = "" } = {},
): Promise<string> {
	const extraction = emptyExtraction();
	extraction.person.name.local = local;
	if (!local && !nickname) extraction.sharedContacts.push(contact("email", "card@example.test"));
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
	const draft = draftFromExtraction(extraction);
	draft.person.nickname = nickname;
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

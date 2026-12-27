import type { AppContext } from "../../src/server/context.ts";
import { savePerson } from "../../src/server/domain/people.ts";
import { embedding, insertFace, insertPhoto, TEST_FACE_MODEL } from "./faces.ts";
import { person } from "./people.ts";

export async function calibrationPerson(ctx: AppContext, name: string) {
	const { id } = await savePerson(
		ctx,
		null,
		{ edit: person({ local: name }), baseUpdatedAt: null },
		"owner",
	);
	return id;
}

/** Eight pairs (one exactly 0.5, the rest 1), plus one person resembling the first by 3 / √29. */
export async function seedCalibration(ctx: AppContext, model = TEST_FACE_MODEL) {
	const add = async (personId: string, vector: Float32Array) =>
		insertFace(ctx, vector, {
			personId,
			model,
			photoId: await insertPhoto(ctx, { personId, facesModel: model }),
		});
	for (let i = 0; i < 8; i++) {
		const id = await calibrationPerson(ctx, `測試 ${i}`);
		const axis = embedding({ [i]: 1 });
		await add(id, axis);
		await add(id, i === 0 ? embedding({ 0: 1, 8: 1, 9: 1, 10: 1 }) : axis);
	}
	const other = await calibrationPerson(ctx, "測試 8");
	return add(other, embedding({ 0: 3, 11: 4, 12: 2 }));
}

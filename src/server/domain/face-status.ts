import type { FaceStatus, UnmatchedFace } from "../../shared/api.ts";
import type { AppContext } from "../context.ts";
import type { Queryable } from "../db/schema.ts";

/** The picture marker distinguishes a missed detection from a scan that has yet to run. */
export function facesWithPicture(db: Queryable) {
	return db
		.selectFrom("face")
		.leftJoin("person_photo", "person_photo.id", "face.person_photo_id")
		.leftJoin("card_image", "card_image.id", "face.card_image_id");
}

export async function confirmedFaceCounts(
	db: Queryable,
	model: string | null,
): Promise<FaceStatus["confirmed"]> {
	const query = facesWithPicture(db).where("face.person_id", "is not", null);
	if (model === null) {
		const { total } = await query
			.select((eb) => eb.fn.countAll().as("total"))
			.executeTakeFirstOrThrow();
		return { current: 0, pending: Number(total), unmatched: 0 };
	}
	const counts = await query
		.select((eb) => [
			eb.fn.countAll().as("total"),
			eb.fn.countAll().filterWhere("face.model", "=", model).as("current"),
			eb.fn
				.countAll()
				.filterWhere("face.model", "!=", model)
				.filterWhere(
					eb.fn.coalesce("person_photo.faces_model", "card_image.faces_model"),
					"=",
					model,
				)
				.as("unmatched"),
		])
		.executeTakeFirstOrThrow();
	const current = Number(counts.current);
	const unmatched = Number(counts.unmatched);
	return { current, pending: Number(counts.total) - current - unmatched, unmatched };
}

export function unmatchedFaces(db: Queryable, model: string) {
	return facesWithPicture(db)
		.where("face.person_id", "is not", null)
		.where("face.model", "!=", model)
		.where((eb) =>
			eb(eb.fn.coalesce("person_photo.faces_model", "card_image.faces_model"), "=", model),
		);
}

export async function listUnmatchedFaces(
	ctx: Pick<AppContext, "db" | "faces">,
): Promise<UnmatchedFace[]> {
	if (!ctx.faces) return [];
	const rows = await unmatchedFaces(ctx.db, ctx.faces.model)
		.innerJoin("person", "person.id", "face.person_id")
		.select([
			"face.id as faceId",
			"person.id as personId",
			"person.name_local",
			"person.name_latin",
			"person.nickname",
			"face.crop_sha as cropSha",
		])
		.orderBy("face.id")
		.execute();
	return rows.map(({ name_local, name_latin, ...rest }) => ({
		...rest,
		name: { local: name_local, latin: name_latin },
	}));
}

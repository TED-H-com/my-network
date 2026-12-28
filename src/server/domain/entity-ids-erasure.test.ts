import { expect, it } from "vitest";
import { snapshot, undonePair } from "../../../test/helpers/entity-ids.ts";
import { deletePerson } from "./lifecycle.ts";

for (const target of ["keeper", "source"] as const) {
	it.each([false, true])(
		`deletePerson leaves the ${target} intact after undo with a NUL suffix and deleteCards=%s`,
		async (deleteCards) => {
			const fixture = await undonePair();
			const { ctx, db } = fixture;
			const before = await snapshot(db);
			await expect(
				deletePerson(ctx, `${fixture[target].id}\0`, { deleteCards }, "owner"),
			).rejects.toMatchObject({
				code: "not_found",
				status: 404,
				message: "Person not found",
			});
			expect(await snapshot(db)).toEqual(before);
		},
	);
}

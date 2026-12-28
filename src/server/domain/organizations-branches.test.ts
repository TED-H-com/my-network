import { expect, it } from "vitest";
import { identity, person } from "../../../test/helpers/people.ts";
import { createTestRuntime } from "../../../test/helpers/runtime.ts";
import { bilingual } from "../../shared/bilingual.ts";
import { editFromDetail } from "../../shared/edit.ts";
import { getOrganization, saveOrganization } from "./organizations.ts";
import { savePerson } from "./people.ts";

it("saves an organization's website and note without invalidating a member's pending edit", async ({
	onTestFinished,
}) => {
	const runtime = await createTestRuntime();
	onTestFinished(() => runtime.dispose());
	const { ctx } = runtime;
	const name = bilingual("範例科技", "Example Technology");
	const edit = person({ local: "王大明" }, { identities: [identity(name, [{ local: "經理" }])] });
	const member = await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
	const orgId = member.identities[0]?.organization?.id;
	expect.assert(orgId);
	const before = await getOrganization(ctx.db, orgId);
	const website = "https://example.org";
	const note = "春季展覽";
	const after = await saveOrganization(
		ctx,
		orgId,
		{ name, kind: before.kind, website, note, baseUpdatedAt: before.updatedAt },
		"owner",
	);
	expect(after).toEqual({ ...before, website, note, updatedAt: expect.any(String) });
	expect(after.updatedAt > before.updatedAt).toBe(true);
	const saved = await savePerson(
		ctx,
		member.id,
		{ edit: { ...editFromDetail(member), note: "會後聯絡" }, baseUpdatedAt: member.updatedAt },
		"owner",
	);
	expect(saved.note).toBe("會後聯絡");
});

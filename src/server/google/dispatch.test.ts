import { expect, it } from "vitest";
import { googleLeaseFixture } from "../../../test/helpers/google-lease.ts";
import { person } from "../../../test/helpers/people.ts";
import { held } from "../../../tools/mock-upstream/testkit.ts";
import { editFromDetail } from "../../shared/edit.ts";
import { writeTransaction } from "../db/util.ts";
import { archivePerson, deletePerson } from "../domain/lifecycle.ts";
import { mergePeople } from "../domain/merge.ts";
import { getPerson, savePerson } from "../domain/people.ts";
import { readSetting, writeSetting } from "../domain/settings.ts";
import { createTag } from "../domain/tags.ts";
import { answerGoogle } from "./sync.ts";

const { fixture, add, send, link, conflict, duringHold } = googleLeaseFixture();
const groups = "/v1/contactGroups";
const create = "/v1/people:batchCreateContacts";
const update = "/v1/people:batchUpdateContacts";
const run = () => readSetting(fixture().ctx.db, "googleRun");
const named = (latin: string) => add(person({ latin }, { note: latin }));

async function edit(id: string, note: string) {
	const { ctx } = fixture();
	const detail = await getPerson(ctx.db, id);
	await savePerson(
		ctx,
		id,
		{ baseUpdatedAt: detail.updatedAt, edit: { ...editFromDetail(detail), note } },
		"owner",
	);
}

it.each(["archive", "merge", "edit", "link", "question", "delete", "unchanged"])(
	"rechecks Send mine after label reconciliation (%s)",
	async (change) => {
		const { ctx, control, advance } = fixture();
		const id = await named("Iris");
		await send();
		const resource = (await link(id)).resource_name;
		await edit(id, "Mine");
		control.google.edit(resource, { biographies: [{ value: "Theirs" }] });
		expect(await send()).toMatchObject({ conflicts: 1 });
		const { row, answer } = await conflict();
		// The second labels call reuses the listing but must mark this newly matched group.
		const tag = await createTag(ctx, { name: "Meadow", category: "custom" }, "owner");
		const group = control.google.addGroup(tag.name);
		const start = control.requests.length;
		control.enqueue({}, {}, {}, { hold: "request" });
		const answering = answerGoogle(ctx, row, { ...answer, decision: "send_mine" }).catch(
			(error) => error,
		);
		await duringHold(`/v1/${group.resourceName}`, async () => {
			if (change === "archive") await archivePerson(ctx, id, "owner");
			if (change === "merge") await mergePeople(ctx, await named("Keeper"), id, "owner");
			if (change === "edit") await edit(id, "Revised");
			if (change === "link")
				await writeTransaction(ctx.db, (tx) =>
					tx
						.updateTable("google_link")
						.set({ deleted_in_google: 1 })
						.where("person_id", "=", id)
						.execute(),
				);
			if (change === "question")
				await writeTransaction(ctx.db, (tx) =>
					tx
						.updateTable("review_item")
						.set({ status: "dismissed" })
						.where("id", "=", row.id)
						.execute(),
				);
			if (change === "delete") {
				await expect(deletePerson(ctx, id, { deleteCards: true }, "owner")).rejects.toMatchObject({
					code: "busy",
				});
				advance(46000);
				await deletePerson(ctx, id, { deleteCards: true }, "owner");
			}
		});
		const outcome = await answering;
		const paths = control.requests.slice(start).map((r) => r.path);
		const expected = ["/token", "/v1/people:batchGet", groups, `/v1/${group.resourceName}`];
		expect(paths).toEqual(change === "unchanged" ? [...expected, update] : expected);
		expect(control.google.contacts.get(resource)?.biographies).toMatchObject([
			{ value: change === "unchanged" ? "Mine" : "Theirs" },
		]);
		if (change === "unchanged") expect(outcome).toBeUndefined();
		else expect(outcome).toMatchObject({ code: change === "delete" ? "busy" : "conflict" });
	},
);

it("stages only eligible creates in order across an archive, a merge and an inherited link", async () => {
	const { ctx, control } = fixture();
	const donor = await named("Donor");
	await send();
	const inherited = await link(donor);
	const archived = await named("Archived");
	const first = await named("Pine");
	const keeper = await named("Keeper");
	const merged = await named("Merged");
	const second = await named("Birch");
	control.enqueue({}, { hold: "request" }, { hold: "create" });
	const sending = send();
	await duringHold(groups, async () => {
		await archivePerson(ctx, archived, "owner");
		await mergePeople(ctx, keeper, donor, "owner");
		await mergePeople(ctx, keeper, merged, "owner");
	});
	await held(control, "create");
	const staged = await run();
	const request = { ...control.requests.at(-1) };
	control.release("create");
	const result = await sending;
	expect(staged).toMatchObject({ pending: 2, last: { skipped: 3 } });
	expect(request).toMatchObject({
		path: create,
		body: {
			contacts: ["Pine", "Birch"].map((value) => ({ contactPerson: { biographies: [{ value }] } })),
		},
	});
	expect(result).toMatchObject({ created: 2, skipped: 4, failed: 0, error: null });
	expect(await run()).toMatchObject({ pending: 0, last: result });
	expect((await link(keeper)).resource_name).toBe(inherited.resource_name);
	for (const [id, value] of [
		[first, "Pine"],
		[second, "Birch"],
	] as const) {
		const saved = await link(id);
		expect(JSON.parse(saved.baseline_json).contributors).toEqual([id]);
		expect(control.google.contacts.get(saved.resource_name)?.biographies).toMatchObject([
			{ value },
		]);
	}
	expect(control.google.contacts.size).toBe(3);
});

it("skips the whole create batch after an archive, merge and edit without staging or sending", async () => {
	const { ctx, control } = fixture();
	const archived = await named("Archived");
	const keeper = await named("Keeper");
	const merged = await named("Merged");
	const edited = await named("Edited");
	control.enqueue({}, { hold: "request" });
	const sending = send();
	await duringHold(groups, async () => {
		await archivePerson(ctx, archived, "owner");
		await mergePeople(ctx, keeper, merged, "owner");
		await edit(edited, "Revised");
	});
	expect(await sending).toMatchObject({ created: 0, skipped: 4, failed: 0, error: null });
	expect(await run()).toMatchObject({ pending: 0 });
	expect(control.requests.filter((r) => r.path === create)).toEqual([]);
	expect(control.google.contacts.size).toBe(0);
	expect(await send()).toMatchObject({ created: 2, failed: 0 });
});

it("rechecks the selection, status and link even when person versions stay unchanged", async () => {
	const { ctx, control } = fixture();
	const donor = await named("Donor");
	await send();
	await archivePerson(ctx, donor, "owner");
	const tag = await createTag(ctx, { name: "Meadow", category: "custom" }, "owner");
	await named("Outside");
	const tagged = (latin: string) =>
		add(person({ latin }, { tags: [{ name: tag.name, category: tag.category, source: "user" }] }));
	const linked = await tagged("Linked");
	const inactive = await tagged("Inactive");
	await tagged("Selected");
	await tagged("Other");
	control.enqueue({}, { hold: "request" });
	const sending = send();
	await duringHold(groups, async () => {
		await writeTransaction(ctx.db, async (tx) => {
			await tx
				.updateTable("google_link")
				.set({ person_id: linked })
				.where("person_id", "=", donor)
				.execute();
			await tx
				.updateTable("person")
				.set({ status: "archived" })
				.where("id", "=", inactive)
				.execute();
			await writeSetting(tx, ctx.now().toISOString(), "googleOptions", {
				tagIds: [tag.id],
				daily: false,
			});
		});
	});
	expect(await sending).toMatchObject({ created: 2, skipped: 3, failed: 0 });
	expect(control.google.contacts.size).toBe(3);
});

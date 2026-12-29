import { expect, it, vi } from "vitest";
import { googleLeaseFixture } from "../../../test/helpers/google-lease.ts";
import { contact, identity, person } from "../../../test/helpers/people.ts";
import { editFromDetail } from "../../shared/edit.ts";
import { newId } from "../../shared/ids.ts";
import * as changelog from "../domain/changelog.ts";
import { deletePerson } from "../domain/lifecycle.ts";
import { mergePeople, undoMergePeople } from "../domain/merge.ts";
import { getPerson, savePerson } from "../domain/people.ts";
import { reviewPayload } from "../domain/review.ts";
import { readSetting, writeSetting } from "../domain/settings.ts";
import { bulkTag } from "../domain/tags.ts";
import { googleWorker, queueGoogleImport, queueSend } from "./jobs.ts";
import { linkIdentity } from "./mapping.ts";
import { answerGoogle } from "./sync.ts";

const { fixture, add, send, receive, finish, link, questions, conflict, takeOver, duringHold } =
	googleLeaseFixture();
const updatePath = "/v1/people:batchUpdateContacts";

async function editNote(id: string, note: string) {
	const { ctx } = fixture();
	const current = await getPerson(ctx.db, id);
	await savePerson(
		ctx,
		id,
		{ edit: { ...editFromDetail(current), note }, baseUpdatedAt: current.updatedAt },
		"owner",
	);
}

async function holdSend(action: () => Promise<void>, path = updatePath) {
	const { ctx, control } = fixture();
	const job = await queueSend(ctx);
	await ctx.db.updateTable("job").set({ max_attempts: 1 }).where("id", "=", job.id).execute();
	if (path === updatePath) control.enqueue({});
	control.enqueue({}, {}, { hold: "request" });
	const sending = googleWorker(ctx).idle();
	await duringHold(path, action);
	await sending;
	expect(control.requests.at(-1)?.responseStatus).toBe(200);
}

async function lateSend(id: string, edited = true) {
	await holdSend(async () => {
		if (edited) {
			fixture().advance(1);
			await editNote(id, "Edited while sending");
		}
		await takeOver();
	});
}

it.each([false, true])(
	"recognizes a label accepted after lease loss (owner edit %s)",
	async (edited) => {
		const { ctx, control } = fixture();
		const tag = { name: "客戶", category: "relationship" } as const;
		const keeper = await add();
		const other = await add(person({ latin: "Meiching Lin" }));
		await bulkTag(ctx, [other], tag, "add", "owner");
		expect(await send()).toMatchObject({ created: 2 });
		const { resource_name: name } = await link(keeper);
		await bulkTag(ctx, [keeper], tag, "add", "owner");
		await lateSend(keeper, edited);
		expect(control.google.contacts.get(name)?.memberships).toHaveLength(2);
		expect(await receive()).toMatchObject({ changed: 0 });
		expect(await questions()).toEqual([]);
		expect(await send()).toMatchObject({ updated: edited ? 1 : 0, conflicts: 0 });
		if (edited)
			expect(control.google.contacts.get(name)?.biographies).toMatchObject([
				{ value: "Edited while sending" },
			]);
	},
);

it("remembers a declined job move after a late language change", async () => {
	const { ctx, control } = fixture();
	const id = await add(
		person(
			{ local: "王大明", latin: "David Wang" },
			{ identities: [identity({ latin: "North" }, [{ local: "主任", latin: "Director" }])] },
		),
	);
	await send();
	const { resource_name: name } = await link(id);
	await ctx.db.updateTable("organization").set({ name_latin: "South" }).execute();
	const past = [{ name: "North", title: "VP" }];
	control.google.edit(name, { organizations: past });
	expect(await send()).toMatchObject({ conflicts: 1 });
	const { row, answer } = await conflict();
	await answerGoogle(ctx, row, { ...answer, decision: "keep_google" });
	const before = JSON.parse((await link(id)).baseline_json).organizations;
	expect(before.keptPastJob).toBe(true);

	// Re-rendering the bilingual title advances its agreement even
	// though only the bilingual name needs writing.
	await writeSetting(ctx.db, ctx.now().toISOString(), "preferences", {
		...(await readSetting(ctx.db, "preferences")),
		language: "en",
	});
	await lateSend(id);
	expect(JSON.parse((await link(id)).baseline_json).organizations).toEqual(before);
	expect(await send()).toMatchObject({ conflicts: 0 });
	expect((await questions()).map((q) => q.status)).toEqual(["resolved"]);
	expect(control.google.contacts.get(name)?.organizations).toEqual(past);
	expect(control.google.contacts.get(name)?.biographies).toMatchObject([
		{ value: "Edited while sending" },
	]);
});

async function heldAnswer(refresh: boolean) {
	const { ctx, control } = fixture();
	const id = await add();
	await send();
	const { resource_name: name } = await link(id);
	control.google.edit(name, { biographies: [{ value: "Google note" }] });
	if (refresh) {
		// A separate send advances the link etag without accepting Google's note.
		await ctx.db.updateTable("person").set({ name_latin: "David Wu" }).execute();
		expect(await send()).toMatchObject({ updated: 1 });
	}
	await editNote(id, "Local note");
	expect(await send()).toMatchObject({ conflicts: 1 });
	const original = await link(id);
	const { row, answer } = await conflict();
	control.enqueue({}, {}, {}, { hold: "request" });
	const done = expect(
		answerGoogle(ctx, row, { ...answer, decision: "send_mine" }),
	).rejects.toMatchObject({ code: "conflict" });
	return { id, name, row, answer, original, done };
}

it("leaves the newer etag and agreement intact when a late answer follows Keep Google's", async () => {
	const { ctx, control, advance } = fixture();
	const { id, name, row, answer, original, done } = await heldAnswer(false);
	const newer = await duringHold(updatePath, async () => {
		advance(46_000);
		await answerGoogle(ctx, row, { ...answer, decision: "keep_google" });
		const newer = await link(id);
		expect(newer.etag).not.toBe(original.etag);
		expect(linkIdentity(newer.baseline_json)).toBe(linkIdentity(original.baseline_json));
		return newer;
	});
	await done;
	expect(control.google.contacts.get(name)?.biographies).toMatchObject([{ value: "Local note" }]);
	expect.soft(await link(id)).toEqual(newer);
	// The late write changed the version the owner just chose to keep.
	expect(await receive()).toMatchObject({ changed: 1 });
});

it("leaves a reimported contact alone when a late answer matches its resource and etag", async () => {
	const { ctx, control, advance } = fixture();
	const { id, name, original, done } = await heldAnswer(true);
	const rebound = await duringHold(updatePath, async () => {
		advance(46_000);
		await deletePerson(ctx, id, { deleteCards: true }, "owner");
		const preview = await queueGoogleImport(ctx, null);
		await finish(preview);
		await finish(
			await queueGoogleImport(ctx, {
				previewId: preview.id,
				decisions: [{ position: 1, action: "new" }],
			}),
		);
		const rebound = await ctx.db
			.selectFrom("google_link")
			.selectAll()
			.where("resource_name", "=", name)
			.executeTakeFirstOrThrow();
		expect(rebound.etag).toBe(original.etag);
		expect(linkIdentity(rebound.baseline_json)).not.toBe(linkIdentity(original.baseline_json));
		return rebound;
	});
	await done;
	expect(control.google.contacts.get(name)?.biographies).toMatchObject([{ value: "Local note" }]);
	expect.soft(await ctx.db.selectFrom("google_link").selectAll().execute()).toEqual([rebound]);
	expect(await receive()).toMatchObject({ changed: 1 });
});

const copiedNote = "Schedule orchid delivery tomorrow morning";
const ownNote = "Office hours";
const biography = (value: string) => ({ biographies: [{ value, contentType: "TEXT_PLAIN" }] });

async function firstMergedUpdate(returned = false) {
	const { ctx, control, advance } = fixture();
	const survivor = await add(person({ latin: "David Wang" }, { note: ownNote }));
	expect(await send()).toMatchObject({ created: 1 });
	const name = (await link(survivor)).resource_name;
	const other = await add(
		person(
			{ latin: "Mei Chen" },
			{ note: copiedNote, contacts: [contact("mobile", "+886911555666")] },
		),
	);
	const keeper = returned ? other : survivor;
	const source = returned ? survivor : other;
	await mergePeople(ctx, keeper, source, "owner");
	async function eraseDuringSend() {
		await expect(undoMergePeople(ctx, source, "owner")).rejects.toMatchObject({ code: "busy" });
		expect((await link(keeper)).baseline_json).not.toMatch(/orchid|911555666/);
		advance(46_000);
		await undoMergePeople(ctx, source, "owner");
		await deletePerson(ctx, other, { deleteCards: true }, "owner");
	}
	async function editedNote(value: string) {
		expect(JSON.stringify(control.google.contacts.get(name))).toContain(copiedNote);
		expect(JSON.stringify([await link(survivor), await questions()])).not.toMatch(
			/orchid|911555666/,
		);
		control.google.edit(name, biography(value));
		expect(await receive()).toMatchObject({ changed: 1 });
		return reviewPayload((await conflict()).row, "google_conflict");
	}
	return { survivor, name, source, other, keeper, eraseDuringSend, editedNote };
}

it.each([false, true])(
	"masks an edited copy of the first merged update accepted after undo and deletion (legacy link %s)",
	async (legacy) => {
		const { ctx, control } = fixture();
		const { survivor, eraseDuringSend, editedNote } = await firstMergedUpdate();
		if (legacy) {
			const saved = JSON.parse((await link(survivor)).baseline_json);
			delete saved.linkId;
			await ctx.db
				.updateTable("google_link")
				.set({ baseline_json: JSON.stringify(saved) })
				.where("person_id", "=", survivor)
				.execute();
		}
		// A refused attempt must leave the keeper's original agreement intact.
		const original = await link(survivor);
		control.enqueue({}, {}, {}, { status: 403 });
		expect(await send()).toMatchObject({ failed: 1, httpStatus: 403 });
		expect((await link(survivor)).baseline_json).toBe(original.baseline_json);
		await holdSend(eraseDuringSend);
		const payload = await editedNote(`Reminder: ${copiedNote}`);
		expect(payload.mine.notes).toBe(ownNote);
		expect(payload.google.notes).toBe("…");
		expect(JSON.stringify(await questions())).not.toContain("orchid");
	},
);

it("protects a phrase from a late Send mine without hiding the keeper's own words", async () => {
	const { ctx, control } = fixture();
	const { survivor, name, eraseDuringSend, editedNote } = await firstMergedUpdate();
	control.google.edit(name, biography("Updated in Google"));
	expect(await send()).toMatchObject({ conflicts: 1 });
	const { row, answer } = await conflict();
	control.enqueue({}, {}, {}, { hold: "request" });
	const done = expect(
		answerGoogle(ctx, row, { ...answer, decision: "send_mine" }),
	).rejects.toMatchObject({ code: "conflict" });
	await duringHold(updatePath, eraseDuringSend);
	await done;
	expect(control.requests.at(-1)?.responseStatus).toBe(200);
	const payload = await editedNote("Confirm orchid delivery tomorrow");
	expect(payload.google.notes).toBe("…");
	expect(JSON.stringify(await questions())).not.toContain("orchid");
	const visible = "New office hours tomorrow";
	control.google.edit(name, biography(visible));
	expect(await receive()).toMatchObject({ changed: 1 });
	expect((await conflict()).row.payload_json).toContain(visible);
	expect((await link(survivor)).baseline_json).not.toContain("orchid");
});

it("protects the deleted keeper's first late write on a returned link after correction", async () => {
	const { control } = fixture();
	const { survivor, name, eraseDuringSend } = await firstMergedUpdate(true);
	await holdSend(eraseDuringSend);
	expect(JSON.stringify(control.google.contacts.get(name))).toContain(copiedNote);
	expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
	const visible = "New office hours tomorrow";
	control.google.edit(name, {
		...biography(visible),
		phoneNumbers: [{ value: "0911-555-666", type: "Work" }],
	});
	expect(await receive()).toMatchObject({ changed: 1 });
	const rows = JSON.stringify(await questions());
	expect(rows).toContain(visible);
	expect(rows).not.toContain("0911-555-666");
	expect(rows).toContain("…");
	expect((await link(survivor)).baseline_json).not.toMatch(/orchid|911555666/);
});

it("masks a copied phrase when the first link is created after undo and deletion", async () => {
	const { ctx, control, advance } = fixture();
	const keeper = await add(person({ latin: "David Wang" }, { note: ownNote }));
	const source = await add(person({ latin: "Mei Chen" }, { note: copiedNote }));
	await mergePeople(ctx, keeper, source, "owner");
	await holdSend(async () => {
		advance(46_000);
		await undoMergePeople(ctx, source, "owner");
		await deletePerson(ctx, source, { deleteCards: true }, "owner");
	}, "/v1/people:batchCreateContacts");
	const created = await link(keeper);
	expect(created.baseline_json).not.toContain("orchid");
	expect(JSON.stringify(control.google.contacts.get(created.resource_name))).toContain(copiedNote);
	control.google.edit(created.resource_name, biography("Confirm orchid delivery tomorrow"));
	expect(await receive()).toMatchObject({ changed: 1 });
	const payload = reviewPayload((await conflict()).row, "google_conflict");
	expect(payload.mine.notes).toBe(ownNote);
	expect(payload.google.notes).toBe("…");
	expect(JSON.stringify(await questions())).not.toContain("orchid");
});

it.each([503, 412, 403, 200, 401])(
	"retains a merged write when a lost reply is followed by HTTP %i",
	async (status) => {
		const { ctx, control } = fixture();
		const { survivor, name, source, other } = await firstMergedUpdate(true);
		control.google.loseNextUpdate = "500";
		// A retry with the original etag can also return an unreadable item.
		// Fail the subsequent lookup so it cannot confirm the earlier send.
		control.enqueue(
			{},
			{},
			{},
			{ retryAfterSeconds: 0 },
			{ status, retryAfterSeconds: 0 },
			...(status === 401 ? [{}] : []),
			...(status === 403 ? [] : [{ status: status === 503 ? 503 : 403 }]),
		);
		await send();
		expect(
			control.requests.filter((r) => r.path === updatePath).map((r) => r.responseStatus),
		).toEqual([500, status, ...(status === 503 ? [503] : status === 401 ? [403] : [])]);
		expect(JSON.stringify(control.google.contacts.get(name))).toContain(copiedNote);
		await undoMergePeople(ctx, source, "owner");
		await deletePerson(ctx, other, { deleteCards: true }, "owner");
		expect(JSON.parse((await link(survivor)).baseline_json)).not.toHaveProperty("mergedSend");
		control.google.edit(name, biography("Confirm orchid delivery tomorrow"));
		await receive();
		const rows = JSON.stringify(await questions());
		expect(rows).toContain("…");
		expect(rows).not.toContain("orchid");
	},
);

it("keeps the agreement for a late merged update when the local record is unchanged", async () => {
	const { keeper } = await firstMergedUpdate();
	await lateSend(keeper, false);
	const saved = JSON.parse((await link(keeper)).baseline_json);
	expect(saved.biographies.mine[0].value).toContain(copiedNote);
	expect(saved.biographies.google).toEqual(saved.biographies.mine);
	expect(saved).not.toHaveProperty("mergedSend");
});

it("confirms a late Review write with the identity assigned to a legacy link", async () => {
	const { ctx, control } = fixture();
	const { keeper, name } = await firstMergedUpdate();
	const saved = JSON.parse((await link(keeper)).baseline_json);
	delete saved.linkId;
	await ctx.db
		.updateTable("google_link")
		.set({ baseline_json: JSON.stringify(saved) })
		.where("person_id", "=", keeper)
		.execute();
	control.google.edit(name, biography("Remote note"));
	expect(await send()).toMatchObject({ conflicts: 1 });
	const { row, answer } = await conflict();
	control.enqueue({}, {}, {}, { hold: "request" });
	const done = expect(
		answerGoogle(ctx, row, { ...answer, decision: "send_mine" }),
	).rejects.toMatchObject({ code: "conflict" });
	const staged = await duringHold(updatePath, async () => {
		const staged = await link(keeper);
		await takeOver();
		return staged;
	});
	await done;
	const confirmed = await link(keeper);
	expect(confirmed.etag).not.toEqual(staged.etag);
	expect(linkIdentity(confirmed.baseline_json)).toEqual(linkIdentity(staged.baseline_json));
	expect(JSON.parse(confirmed.baseline_json).biographies.mine[0].value).toContain(copiedNote);
});

it.each([false, true])(
	"ignores an outstanding send older than the merge (returned %s)",
	async (returned) => {
		const { ctx } = fixture();
		const owner = await add();
		await send();
		const saved = JSON.parse((await link(owner)).baseline_json);
		saved.mergedSend = { written: saved.names.written, fields: ["biographies"], language: "en" };
		await ctx.db
			.updateTable("google_link")
			.set({ baseline_json: JSON.stringify(saved) })
			.where("person_id", "=", owner)
			.execute();
		const other = await add(person({ latin: "Mei Chen" }, { note: copiedNote }));
		const source = returned ? owner : other;
		await mergePeople(ctx, returned ? other : owner, source, "owner");
		await undoMergePeople(ctx, source, "owner");
		const undo = await ctx.db
			.selectFrom("change_log")
			.select("after_json")
			.where("entity_type", "=", "merge")
			.where("entity_id", "=", source)
			.where("action", "=", "unmerge")
			.executeTakeFirstOrThrow();
		expect(JSON.parse(undo.after_json ?? "{}")).not.toHaveProperty(
			returned ? "returnedGoogleLink" : "googleLinkId",
		);
		await deletePerson(ctx, other, { deleteCards: true }, "owner");
		expect(JSON.parse((await link(owner)).baseline_json)).toEqual(saved);
	},
);

it("does not stage contact details for a merged membership-only update", async () => {
	const { ctx } = fixture();
	const { keeper } = await firstMergedUpdate();
	await send();
	const before = JSON.parse((await link(keeper)).baseline_json);
	await bulkTag(ctx, [keeper], { name: "客戶", category: "relationship" }, "add", "owner");
	expect(await send()).toMatchObject({ updated: 1 });
	const after = JSON.parse((await link(keeper)).baseline_json);
	expect(after.memberships).not.toEqual(before.memberships);
	expect(after.erased).toEqual(before.erased);
});

it("retains the merged send if a retry needs a refresh and the refresh is refused", async () => {
	const { ctx, control } = fixture();
	const { source, other, name } = await firstMergedUpdate(true);
	control.google.loseNextUpdate = "500";
	control.enqueue({}, {}, {}, { retryAfterSeconds: 0 }, { status: 401 }, { status: 403 });
	expect(await send()).toMatchObject({ httpStatus: 403 });
	expect(JSON.stringify(control.google.contacts.get(name))).toContain(copiedNote);
	await undoMergePeople(ctx, source, "owner");
	await deletePerson(ctx, other, { deleteCards: true }, "owner");
	control.google.edit(name, biography("Confirm orchid delivery tomorrow"));
	await receive();
	const rows = JSON.stringify(await questions());
	expect(rows).toContain("…");
	expect(rows).not.toContain("orchid");
});

it.each(["lease", "owner", "baseline"] as const)(
	"abandons the staged update if the %s changes after reading its merge",
	async (change) => {
		const { ctx, control } = fixture();
		const { keeper, source } = await firstMergedUpdate();
		const before = await link(keeper);
		let expected = before.baseline_json;
		let holder = keeper;
		const read = changelog.currentMerge;
		let interrupted = false;
		const spy = vi.spyOn(changelog, "currentMerge").mockImplementation(async (db, id, action) => {
			const result = await read(db, id, action);
			if (id === source && !interrupted) {
				interrupted = true;
				if (change === "lease") await takeOver();
				else if (change === "owner") {
					holder = await add(person({ latin: "Taylor Clark" }));
					await mergePeople(ctx, holder, keeper, "owner");
				} else {
					// Reproduce a competing baseline-only commit, keeping etag and owner.
					expected = JSON.stringify({ ...JSON.parse(expected), linkId: newId() });
					await ctx.db
						.updateTable("google_link")
						.set({ baseline_json: expected })
						.where("person_id", "=", keeper)
						.execute();
				}
			}
			return result;
		});
		try {
			const job = await queueSend(ctx);
			await ctx.db.updateTable("job").set({ max_attempts: 1 }).where("id", "=", job.id).execute();
			await googleWorker(ctx).idle();
		} finally {
			spy.mockRestore();
		}
		expect(interrupted).toBe(true);
		expect(control.requests.some((r) => r.path === updatePath)).toBe(false);
		expect((await link(holder)).baseline_json).toBe(expected);
	},
);

it("confirms a merged update on reread after an applied write loses its reply", async () => {
	const { control } = fixture();
	const { keeper, name } = await firstMergedUpdate();
	control.google.loseNextUpdate = "500";
	control.enqueue({}, {}, {}, { retryAfterSeconds: 0 });
	expect(await send()).toMatchObject({ updated: 1, skipped: 0, failed: 0 });
	expect(
		control.requests.filter((r) => r.path === updatePath).map((r) => r.responseStatus),
	).toEqual([500, 200]);
	const saved = JSON.parse((await link(keeper)).baseline_json);
	expect(saved.biographies.mine[0].value).toContain(copiedNote);
	expect(saved.biographies.google).toEqual(control.google.contacts.get(name)?.biographies);
	expect(saved).not.toHaveProperty("mergedSend");
});

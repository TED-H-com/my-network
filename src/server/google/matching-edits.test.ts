import { expect, it } from "vitest";
import { googleFixture } from "../../../test/helpers/google.ts";
import { contact, identity, person } from "../../../test/helpers/people.ts";
import { editFromDetail, type PersonEdit } from "../../shared/edit.ts";
import { getPerson, savePerson } from "../domain/people.ts";
import { reviewPayload } from "../domain/review.ts";
import { answerReviewItem } from "../domain/review-actions.ts";
import { readSetting, writeSetting } from "../domain/settings.ts";
import type { Field, Fields } from "./fields.ts";
import { googleStatus, googleWorker, queueReceive, queueSend } from "./jobs.ts";
import { readAgreement, readBaseline } from "./mapping.ts";

const fixture = googleFixture();
const taylor = { latin: "Taylor" };

async function send() {
	const { ctx } = fixture();
	const { id } = await queueSend(ctx);
	await googleWorker(ctx).idle();
	const { last } = await googleStatus(ctx);
	expect(last).toMatchObject({ jobId: id, failed: 0 });
	return last;
}

const open = () =>
	fixture().ctx.db.selectFrom("review_item").selectAll().where("status", "=", "open").execute();

async function receive(changed: number) {
	const { ctx } = fixture();
	const { id } = await queueReceive(ctx);
	await googleWorker(ctx).idle();
	const { lastReceive } = await googleStatus(ctx);
	if (!changed) expect(await open()).toEqual([]);
	expect(lastReceive).toMatchObject({ jobId: id, failed: 0, changed });
	return lastReceive;
}

async function fullRead() {
	const { ctx, control, advance } = fixture();
	const { syncToken } = await readSetting(ctx.db, "googleRun");
	expect.assert(syncToken);
	control.google.ageToken(syncToken);
	advance(1000);
	expect((await receive(0))?.fullReadAt).toBe(ctx.now().toISOString());
}

async function question(action: "google_update" | "google_conflict") {
	const rows = await open();
	expect(rows).toHaveLength(1);
	const [row] = rows;
	expect.assert(row && row.kind === action);
	const payload = reviewPayload(row, action);
	const { hash, etag } = payload;
	const choose = (decision: "keep_google" | "send_mine" | "keep_mine") =>
		answerReviewItem(
			fixture().ctx,
			row.id,
			decision === "keep_mine"
				? { action: "google_update", decision, hash, etag }
				: { action: "google_conflict", decision, hash, etag },
			"owner",
		);
	return { payload, choose };
}

async function setup(edit: PersonEdit) {
	const { ctx, control, connect } = fixture();
	await connect();
	const first = await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
	expect(await send()).toMatchObject({ created: 1 });
	const link = () =>
		ctx.db
			.selectFrom("google_link")
			.selectAll()
			.where("person_id", "=", first.id)
			.executeTakeFirstOrThrow();
	const { resource_name: resource } = await link();
	const patch = (fields: Fields) =>
		control.google.edit(resource, fields).person.metadata.sources[0]?.updateTime;
	const remote = () => control.google.contacts.get(resource);
	const writes = () => control.requests.filter((r) => r.path.endsWith("batchUpdateContacts"));
	async function agreement(key: Field) {
		const stored = readAgreement(key, readBaseline((await link()).baseline_json)[key]);
		expect.assert(stored);
		return stored;
	}
	async function change(update: (edit: PersonEdit) => void) {
		const current = await getPerson(ctx.db, first.id);
		const edit = editFromDetail(current);
		update(edit);
		return savePerson(ctx, first.id, { edit, baseUpdatedAt: current.updatedAt }, "owner");
	}
	return { ctx, patch, remote, writes, agreement, change };
}

it("closes a note deletion matched by hand and remembers the empty copy", async () => {
	const { patch, change, agreement, writes, remote } = await setup(
		person(taylor, { note: "Met at Expo" }),
	);
	const updateTime = patch({ biographies: [] });
	await receive(1);
	const { payload } = await question("google_update");
	expect(payload.mine).toEqual({
		notes: { entries: [], removed: [{ value: "Met at Expo", contentType: "TEXT_PLAIN" }] },
	});
	expect(payload.google).toEqual({ notes: { entries: [] } });
	expect(payload.received?.manual).toEqual(["notes"]);
	await change((edit) => {
		edit.note = "";
	});
	await fullRead();
	expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
	expect(writes()).toHaveLength(0);
	expect(remote()?.biographies).toEqual([]);
	expect(await agreement("biographies")).toMatchObject({ mine: [], google: [], updateTime });
	await fullRead();
});

it("keeps a Google city pending beside a matching street replacement", async () => {
	const { patch, change, agreement, writes, remote } = await setup(
		person(taylor, {
			contacts: [contact("address", "1 Hill St"), contact("address", "2 Lake St")],
		}),
	);
	const prior = await agreement("addresses");
	const [hill] = prior.google;
	const river = { type: "Home", formattedValue: "3 River St", streetAddress: "3 River St" };
	await change((edit) => {
		const lake = edit.contacts[1];
		expect.assert(lake);
		lake.value = river.formattedValue;
	});
	const addresses = [{ ...hill, city: "Taipei" }, river];
	patch({ addresses });
	expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
	expect(writes()).toHaveLength(0);
	expect(remote()?.addresses).toEqual(addresses);
	const saved = await agreement("addresses");
	expect(saved.google).toEqual([hill, river]);
	expect(saved.updateTime).toBe(prior.updateTime);
	await receive(1);
	const { payload } = await question("google_update");
	expect(payload.mine).toEqual({
		addresses: { entries: [{ formattedValue: "1 Hill St", city: "" }] },
	});
	expect(payload.google).toEqual({
		addresses: { entries: [{ formattedValue: "1 Hill St", city: "Taipei" }] },
	});
	expect(payload.received?.manual).toEqual(["addresses"]);
});

it("retires the old nickname beside a matching replacement and a Google-only addition", async () => {
	const { patch, change, agreement, remote, writes } = await setup(
		person(taylor, { nickname: "T" }),
	);
	const prior = await agreement("nicknames");
	expect(prior.contactIds).toBeUndefined();
	await change((edit) => {
		edit.nickname = "Tay";
	});
	const matching = { value: "Tay" };
	const extra = { value: "Coach" };
	patch({ nicknames: [matching, extra] });
	expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
	expect(writes()).toHaveLength(0);
	expect(remote()?.nicknames).toEqual([matching, extra]);
	expect(await agreement("nicknames")).toMatchObject({
		mine: [matching],
		google: [matching],
		updateTime: prior.updateTime,
	});
	await receive(1);
	const { payload } = await question("google_update");
	expect(payload.mine).toEqual({ nickname: { entries: [] } });
	expect(payload.google).toEqual({ nickname: { entries: [], added: [extra] } });
	expect(payload.received?.manual).toEqual(["nickname"]);
});

it.each(["first", "second"])(
	"recognizes removal of the %s identical phone while sending a different local addition",
	async (which) => {
		const { patch, change, agreement, remote, writes } = await setup(
			person(taylor, {
				contacts: [contact("mobile", "0912111222"), contact("mobile", "0912111222")],
			}),
		);
		const prior = await agreement("phoneNumbers");
		const [retained] = prior.google;
		const local = { type: "Mobile", value: "+886933777888" };
		const saved = await change((edit) => {
			edit.contacts.splice(which === "first" ? 0 : 1, 1);
			edit.contacts.push(contact("mobile", local.value));
		});
		patch({ phoneNumbers: [retained] });
		await receive(0);
		expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
		expect(writes()).toHaveLength(1);
		expect(remote()?.phoneNumbers).toEqual([retained, local]);
		expect(await agreement("phoneNumbers")).toMatchObject({
			contactIds: saved.contacts.map((c) => c.id),
			google: [retained, local],
			mine: [retained, local],
		});
		await fullRead();
	},
);

it("uses a Google phone once and sends the second equal local occurrence", async () => {
	const { patch, change, agreement, remote, writes } = await setup(person(taylor));
	const phone = { type: "Mobile", value: "+886912111222" };
	await change((edit) => {
		edit.contacts.push(contact("mobile", phone.value), contact("mobile", phone.value));
	});
	patch({ phoneNumbers: [phone] });
	await receive(0);
	expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
	expect(writes()).toHaveLength(1);
	expect(remote()?.phoneNumbers).toEqual([phone, phone]);
	expect(await agreement("phoneNumbers")).toMatchObject({
		mine: [phone, phone],
		google: [phone, phone],
	});
	await fullRead();
});

it("accepts a bilingual name and employer already rendered in the new export language", async () => {
	const { ctx, patch, agreement, remote, writes } = await setup(
		person(
			{ local: "王大明", latin: "David Wang" },
			{
				identities: [identity({ local: "北方", latin: "North" }, [{ latin: "Lead" }])],
			},
		),
	);
	expect((await agreement("names")).mine).toMatchObject([{ familyName: "王大明 David Wang" }]);
	expect((await agreement("organizations")).mine).toMatchObject([{ name: "北方 North" }]);
	await writeSetting(ctx.db, ctx.now().toISOString(), "preferences", {
		...(await readSetting(ctx.db, "preferences")),
		language: "en",
	});
	const names = [{ familyName: "David Wang 王大明" }];
	const organizations = [{ name: "North 北方", title: "Lead" }];
	const updateTime = patch({ names, organizations });
	await receive(0);
	expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
	expect(writes()).toHaveLength(0);
	expect(remote()).toMatchObject({ names, organizations });
	expect(await agreement("names")).toMatchObject({ google: names, language: "en", updateTime });
	expect(await agreement("organizations")).toMatchObject({
		google: organizations,
		language: "en",
		updateTime,
	});
	await fullRead();
});

const past = { name: "North", title: "VP" };
const promotion = { name: "South", title: "Chair" };

async function declineMove() {
	const data = await setup(
		person(taylor, {
			identities: [identity({ latin: "North" }, [{ latin: "Director" }])],
		}),
	);
	const { patch, agreement, change } = data;
	await change((edit) => {
		const role = edit.identities[0];
		expect.assert(role);
		role.organizationId = null;
		role.organization.latin = "South";
	});
	patch({ organizations: [past] });
	expect(await send()).toMatchObject({ conflicts: 1 });
	const { payload, choose } = await question("google_conflict");
	expect(payload.mine).toEqual({
		organization: { entries: [], added: [{ name: "South", title: "Director" }] },
	});
	expect(payload.google).toEqual({ organization: { entries: [], removed: [past] } });
	await choose("keep_google");
	const declined = await agreement("organizations");
	expect(declined).toMatchObject({ keptPastJob: true, carried: { 0: past }, google: [past] });
	await change((edit) => {
		const title = edit.identities[0]?.titles[0];
		expect.assert(title);
		title.title.latin = promotion.title;
	});
	return { ...data, declined };
}

it("still asks about a removed past job beside a matching promotion after declining a move", async () => {
	const { patch, agreement, declined, remote, writes } = await declineMove();
	patch({ organizations: [promotion] });
	expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
	expect(writes()).toHaveLength(0);
	expect(remote()?.organizations).toEqual([promotion]);
	expect(await agreement("organizations")).toMatchObject({
		keptPastJob: true,
		mine: [promotion],
		google: [past, promotion],
		updateTime: declined.updateTime,
	});
	await receive(1);
	const { payload } = await question("google_update");
	expect(payload.mine).toEqual({ organization: { entries: [], removed: [past] } });
	expect(payload.google).toEqual({ organization: { entries: [] } });
	expect(payload.received?.manual).toEqual(["organization"]);
});

it("sends a department once when Google has a second copy of the job and an unreviewed employer", async () => {
	const { patch, agreement, remote, change } = await declineMove();
	expect(await send()).toMatchObject({ conflicts: 1 });
	const add = await question("google_conflict");
	expect(add.payload.mine).toEqual({ organization: { entries: [], added: [promotion] } });
	expect(add.payload.google).toEqual({ organization: { entries: [] } });
	await add.choose("send_mine");
	const job = { ...promotion, department: "" };
	expect(remote()?.organizations).toEqual([job, past]);

	// Accept a second occurrence. Its managed columns match the primary job.
	const other = { ...job, location: "Taipei" };
	patch({ organizations: [job, other, past] });
	await receive(1);
	const duplicate = await question("google_update");
	expect(duplicate.payload.mine).toEqual({ organization: { entries: [] } });
	expect(duplicate.payload.google).toEqual({
		organization: { entries: [], added: [{ ...promotion, location: "Taipei" }] },
	});
	await duplicate.choose("keep_mine");
	const prior = await agreement("organizations");
	expect(prior.google).toEqual([job, other, past]);

	await change((edit) => {
		const role = edit.identities[0];
		expect.assert(role);
		role.department.latin = "Sales";
	});
	const extra = { name: "East" };
	patch({ organizations: [job, other, past, extra] });
	expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
	const updated = { ...job, department: "Sales" };
	expect(remote()?.organizations).toEqual([updated, other, past, extra]);
	expect(await agreement("organizations")).toMatchObject({
		carried: { 0: updated },
		google: [updated, other, past],
		updateTime: prior.updateTime,
	});
	await receive(1);
	const { payload } = await question("google_update");
	expect(payload.mine).toEqual({ organization: { entries: [] } });
	expect(payload.google).toEqual({ organization: { entries: [], added: [extra] } });
	expect(payload.received?.manual).toEqual(["organization"]);
});

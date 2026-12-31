import { expect, it } from "vitest";
import { googleFixture } from "../../../test/helpers/google.ts";
import { contact, identity, person } from "../../../test/helpers/people.ts";
import { editFromDetail, type PersonEdit } from "../../shared/edit.ts";
import { getPerson, savePerson } from "../domain/people.ts";
import { reviewPayload } from "../domain/review.ts";
import { answerReviewItem } from "../domain/review-actions.ts";
import { googleImportJob, readGooglePreview } from "./import.ts";
import { googleStatus, googleWorker, queueGoogleImport, queueSend } from "./jobs.ts";

const fixture = googleFixture();
const resource = "people/fern";
const profile = {
	value: "https://example.test/#/profile",
	type: "profile",
	formattedType: "Profile",
};
const team = { value: "https://example.test/#/team", type: "Team" };
const home = {
	urls: [profile],
	phoneNumbers: [{ value: "+1 202 555 0142", type: "home" }],
	emailAddresses: [{ value: "fern@example.test", type: "home" }],
};
const work = {
	urls: [team],
	phoneNumbers: [{ value: "+12025550142", type: "Desk" }],
	emailAddresses: [{ value: "Fern@example.test", type: "Desk" }],
};
const both = {
	urls: [profile, team],
	phoneNumbers: [...home.phoneNumbers, ...work.phoneNumbers],
	emailAddresses: [...home.emailAddresses, ...work.emailAddresses],
};

async function merge(site = team) {
	const { ctx, control, connect } = fixture();
	await connect();
	const role = identity({ latin: "Quill" }, [], {
		isPrimary: true,
		contacts: [
			contact("website", site.value, { label: site.type }),
			contact("phone", "+12025550142", { label: "Desk" }),
			contact("email", "Fern@example.test", { label: "Desk" }),
		],
	});
	const edit = person({ latin: "Iris Fern" }, { identities: [role] });
	const local = await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
	control.google.edit(resource, {
		names: [{ givenName: "Iris", familyName: "Fern" }],
		organizations: [{ name: "Quill" }],
		memberships: [
			{ contactGroupMembership: { contactGroupResourceName: "contactGroups/myContacts" } },
		],
		...home,
	});
	await queueGoogleImport(ctx, null);
	await googleWorker(ctx).idle();
	const { previewId } = await readGooglePreview(ctx.db);
	const { id } = await queueGoogleImport(ctx, {
		previewId,
		decisions: [{ action: "merge", position: 1, personId: local.id }],
	});
	await googleWorker(ctx).idle();
	expect(await googleImportJob(ctx.db, id)).toMatchObject({
		status: "done",
		report: { merged: [{ personId: local.id }] },
	});
	const saved = await getPerson(ctx.db, local.id);
	expect(saved.contacts.find((c) => c.kind === "website")?.value).toBe(profile.value);
	expect(saved.identities[0]?.contacts.find((c) => c.kind === "website")?.value).toBe(site.value);
	return async (update: (edit: PersonEdit) => void) => {
		const current = await getPerson(ctx.db, saved.id);
		const edit = editFromDetail(current);
		update(edit);
		await savePerson(ctx, saved.id, { edit, baseUpdatedAt: current.updatedAt }, "owner");
	};
}

async function send(
	expected: Record<keyof typeof both, { type: string; value: string }[]>,
	write = true,
) {
	const { ctx, control } = fixture();
	const start = control.requests.length;
	const { id } = await queueSend(ctx);
	await googleWorker(ctx).idle();
	expect((await googleStatus(ctx)).last).toMatchObject({
		jobId: id,
		updated: write ? 1 : 0,
		unchanged: write ? 0 : 1,
		conflicts: 0,
		failed: 0,
	});
	expect(
		control.requests.slice(start).filter((r) => r.path.endsWith(":batchUpdateContacts")),
	).toHaveLength(write ? 1 : 0);
	const remote = control.google.contacts.get(resource);
	expect({
		urls: remote?.urls,
		phoneNumbers: remote?.phoneNumbers,
		emailAddresses: remote?.emailAddresses,
	}).toEqual(expected);
}

it("sends the role once beside the imported personal details", async () => {
	await merge();
	await send(both);
	await send(both, false);
});

it.each(["before", "after"])("removes only the role details %s the first send", async (when) => {
	const change = await merge();
	if (when === "after") await send(both);
	await change((edit) => {
		const [role] = edit.identities;
		expect.assert(role);
		role.contacts = [];
	});
	await send(home, when === "after");
	await send(home, false);
});

it.each(["before", "after"])(
	"removes only the personal details %s the first send",
	async (when) => {
		const change = await merge();
		if (when === "after") await send(both);
		await change((edit) => {
			edit.contacts = [];
		});
		await send(work);
		await send(work, false);
	},
);

it.each(["before", "after"])("relabels the personal website %s the first send", async (when) => {
	const change = await merge();
	if (when === "after") await send(both);
	await change((edit) => {
		const site = edit.contacts.find((c) => c.kind === "website");
		expect.assert(site);
		site.label = "Portfolio";
	});
	const expected = { ...both, urls: [{ ...profile, type: "Portfolio" }, team] };
	await send(expected);
	await send(expected, false);
});

it("keeps the personal website when removing the role website and changing the personal label together", async () => {
	const change = await merge();
	await send(both);
	await change((edit) => {
		const site = edit.contacts.find((c) => c.kind === "website");
		const [role] = edit.identities;
		expect.assert(site && role);
		role.contacts = role.contacts.filter((c) => c.kind !== "website");
		site.label = "Portfolio";
	});
	const expected = { ...both, urls: [{ ...profile, type: "Portfolio" }] };
	await send(expected);
	await send(expected, false);
});

async function omitHistory(field: "contactIds" | "carried") {
	const { db } = fixture().ctx;
	const link = await db.selectFrom("google_link").selectAll().executeTakeFirstOrThrow();
	const baseline = JSON.parse(link.baseline_json);
	for (const key of Object.keys(both)) delete baseline[key][field];
	await db
		.updateTable("google_link")
		.set({ baseline_json: JSON.stringify(baseline) })
		.where("person_id", "=", link.person_id)
		.execute();
}

it("keeps exact personal details when an older agreement lacks contact IDs", async () => {
	const change = await merge();
	await send(both);
	await omitHistory("contactIds");
	await change((edit) => {
		const [role] = edit.identities;
		expect.assert(role);
		role.contacts = [];
	});
	await send(home);
	await send(home, false);
});

it("sends a new role website label without replacing the personal website", async () => {
	const change = await merge();
	await send(both);
	await change((edit) => {
		const site = edit.identities[0]?.contacts.find((c) => c.kind === "website");
		expect.assert(site);
		site.label = "Project";
	});
	const expected = { ...both, urls: [profile, { ...team, type: "Project" }] };
	await send(expected);
	await send(expected, false);
});

it("relabels the imported occurrence when both websites display identically", async () => {
	const same = { value: profile.value, type: "個人檔案" };
	const change = await merge(same);
	await change((edit) => {
		const site = edit.contacts.find((c) => c.kind === "website");
		expect.assert(site);
		expect(site.label).toBe(same.type);
		site.label = "Portfolio";
	});
	const expected = { ...both, urls: [{ ...profile, type: "Portfolio" }, same] };
	await send(expected);
	await send(expected, false);
});

it.each([
	{ remove: "role", legacy: false },
	{ remove: "personal", legacy: false },
	{ remove: "role", legacy: true },
	{ remove: "personal", legacy: true },
])(
	"handles deleting $remove details after keeping Google's removal of the role copies (legacy $legacy)",
	async ({ remove, legacy }) => {
		const change = await merge();
		await send(both);
		const { ctx, control } = fixture();
		control.google.edit(resource, home);
		await change((edit) => {
			edit.note = "Draft";
		});
		await queueSend(ctx);
		await googleWorker(ctx).idle();
		expect((await googleStatus(ctx)).last).toMatchObject({ conflicts: 1, updated: 0 });
		const question = () =>
			ctx.db
				.selectFrom("review_item")
				.selectAll()
				.where("kind", "=", "google_conflict")
				.where("status", "=", "open")
				.executeTakeFirstOrThrow();
		const first = await question();
		const { hash, etag } = reviewPayload(first, "google_conflict");
		await answerReviewItem(
			ctx,
			first.id,
			{ action: "google_conflict", decision: "keep_google", hash, etag },
			"owner",
		);
		if (legacy) await omitHistory("carried");
		await change((edit) => {
			const [role] = edit.identities;
			expect.assert(role);
			if (remove === "role") role.contacts = [];
			else edit.contacts = [];
		});
		if (legacy) {
			const start = control.requests.length;
			await queueSend(ctx);
			await googleWorker(ctx).idle();
			expect((await googleStatus(ctx)).last).toMatchObject({ conflicts: 1, updated: 0, failed: 0 });
			expect(
				control.requests.slice(start).filter((r) => r.path.endsWith(":batchUpdateContacts")),
			).toEqual([]);
			expect(control.google.contacts.get(resource)).toMatchObject(home);
			expect(reviewPayload(await question(), "google_conflict").google).toEqual({
				websites: { entries: [], removed: home.urls },
				phones: { entries: [], removed: home.phoneNumbers },
				emails: { entries: [], removed: home.emailAddresses },
			});
			return;
		}
		const expected = remove === "role" ? home : { urls: [], phoneNumbers: [], emailAddresses: [] };
		await send(expected);
		await send(expected, false);
	},
);

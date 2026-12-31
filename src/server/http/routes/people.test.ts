import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { relationship, wangFirstCard } from "../../../../test/helpers/drafts.ts";
import { signedInApp, type TestClient } from "../../../../test/helpers/http.ts";
import { renderTestCard } from "../../../../test/helpers/images.ts";
import { insertLegacyTag } from "../../../../test/helpers/legacy-tags.ts";
import {
	contact,
	identity,
	person,
	personWithTags,
	wangDaming,
} from "../../../../test/helpers/people.ts";
import {
	createTestRuntime,
	duringRead,
	type TestRuntime,
} from "../../../../test/helpers/runtime.ts";
import { Hold, readsTable } from "../../../../test/helpers/staging.ts";
import { MOCK_API_KEY } from "../../../../tools/mock-upstream/server.ts";
import { useMockUpstream, waitFor } from "../../../../tools/mock-upstream/testkit.ts";
import {
	cardSummarySchema,
	duplicateScanSchema,
	mergeResultSchema,
	organizationListSchema,
	personListSchema,
	roleMergeResultSchema,
	type ServerEvent,
	selfSchema,
	tagSuggestionOutcomeSchema,
} from "../../../shared/api.ts";
import { editFromDetail, type PersonSave, personSaveSchema } from "../../../shared/edit.ts";
import { personDetailSchema, tagSchema } from "../../../shared/model.ts";
import { createApiToken } from "../../auth/tokens.ts";
import { createCard } from "../../domain/cards.ts";
import { confirmCard } from "../../domain/confirm.ts";
import { deletePerson } from "../../domain/lifecycle.ts";
import { savePerson } from "../../domain/people.ts";
import { snapshotPersonEdit } from "../../domain/people-read.ts";
import { createCardWork } from "../../domain/pipeline.ts";
import { saveAiSettings } from "../../domain/settings.ts";

describe("people over HTTP", () => {
	const mock = useMockUpstream();
	let runtime: TestRuntime;
	let client: TestClient;
	beforeEach(async () => {
		runtime = await createTestRuntime(
			{ MYNETWORK_TIME_ZONE: "Asia/Taipei" },
			{ now: () => new Date("2026-12-26T18:15:00Z") },
		);
		client = await signedInApp(runtime);
	});
	afterEach(async () => {
		await runtime.dispose();
	});

	const root = "/api/people";
	const post = (path: string, body: unknown = {}) =>
		client.request(root + path, { method: "POST", body: JSON.stringify(body) });
	const create = async (edit = wangDaming()) => {
		const response = await post("", { edit, baseUpdatedAt: null });
		expect(response.status).toBe(201);
		return personDetailSchema.parse(await response.json());
	};
	const get = async (id: string) =>
		personDetailSchema.parse(await (await client.request(`${root}/${id}`)).json());
	const list = async (query: string) =>
		personListSchema.parse(await (await client.request(`${root}?${query}`)).json());
	const self = async () =>
		selfSchema.parse(await (await client.request("/api/self")).json()).person;

	it("round-trips supplementary names and notes at their code point limits and refuses one more", async () => {
		const local = "𠮷".repeat(500);
		const note = "🪪".repeat(20_000);
		const base = await create(person({ local }, { note }));
		expect(base.name.local).toBe(local);
		expect(base.note).toBe(note);
		const edit = editFromDetail(base);
		edit.nickname = "小吉";
		const save = () =>
			client.request(`${root}/${base.id}`, {
				method: "PUT",
				body: JSON.stringify({ edit, baseUpdatedAt: base.updatedAt }),
			});
		edit.note = `${note}x`;
		expect((await save()).status).toBe(400);
		edit.note = note;
		edit.name.local = `${local}字`;
		expect((await save()).status).toBe(400);
		expect(await get(base.id)).toEqual(base);
		edit.name.local = local;
		expect((await save()).status).toBe(200);
		expect(await get(base.id)).toMatchObject({ name: { local }, note, nickname: "小吉" });
	});

	it("excludes draft and archived meeting details even if linked to a person", async () => {
		const { ctx } = runtime;
		const { id } = await create();
		const card = await createCard(ctx, { front: await renderTestCard() });
		for (const status of ["draft", "archived", "confirmed"] as const) {
			await ctx.db
				.updateTable("card")
				.set({ person_id: id, status, occasion: "Test meeting" })
				.where("id", "=", card.id)
				.execute();
			expect((await get(id)).cards.map((c) => c.occasion)).toEqual(
				status === "confirmed" ? ["Test meeting"] : [],
			);
		}
	});
	it.each(["GET", "PUT", "contacted", "archive"])(
		"%s keeps the introduction count with its card",
		async (method) => {
			const { ctx } = runtime;
			const intro = await create(person({ latin: "Ana" }));
			const card = await createCard(ctx, { front: await renderTestCard() });
			const { personId } = await confirmCard(
				ctx,
				card.id,
				{
					draft: wangFirstCard(),
					personId: null,
					baseUpdatedAt: null,
					isSelf: false,
					relationship: relationship({ introducerPersonId: intro.id }),
					faceIds: [],
				},
				"owner",
			);
			const path = `/api/people/${personId}`;
			const resource = "people/c1";
			await ctx.db
				.insertInto("google_link")
				.values({
					person_id: personId,
					resource_name: resource,
					deleted_in_google: 1,
					keep_after_merge: 0,
					etag: "v1",
					baseline_json: "{}",
					last_synced_at: ctx.now().toISOString(),
					last_error: "",
				})
				.execute();
			const saved = await get(personId);
			expect(saved.googleStoppedResourceName).toBe(resource);
			expect(saved.introducerCounts).toEqual({ [intro.id]: 1 });
			const edit = await snapshotPersonEdit(ctx.db, personId);
			let images = 0;
			const result = await duringRead(
				runtime,
				new Hold(
					(node) => readsTable("card_image")(node) && ++images === (method === "PUT" ? 2 : 1),
				),
				async (reader) => {
					const app = await signedInApp(reader);
					const response =
						method === "GET"
							? await app.request(path)
							: method === "PUT"
								? await app.request(path, {
										method,
										body: JSON.stringify({
											edit: { ...edit, nickname: "Changed" },
											baseUpdatedAt: saved.updatedAt,
										}),
									})
								: await app.request(`${path}/${method}`, { method: "POST", body: "{}" });
					expect(response.status).toBe(200);
					return personDetailSchema.parse(await response.json());
				},
				() => deletePerson(ctx, personId, { deleteCards: true }, "owner"),
			);
			if (method === "GET") expect(result).toEqual(saved);
			if (method === "PUT") expect(result.nickname).toBe("Changed");
			if (method === "contacted") expect(result.lastContactedDate).toBe("2026-12-27");
			if (method === "archive") expect(result.status).toBe("archived");
			expect(result.googleStoppedResourceName).toBe(resource);
			expect(result.cards).toMatchObject([{ id: card.id, introducerPersonId: intro.id }]);
			expect(result.introducerCounts).toEqual({ [intro.id]: 1 });
		},
	);

	it("keeps the active self selection and its roles in one read", async () => {
		const { ctx } = runtime;
		const edit = person(
			{ latin: "Owner" },
			{ isSelf: true, identities: [identity({ latin: "Studio" }, [{ latin: "Editor" }])] },
		);
		const saved = await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
		const result = await duringRead(
			runtime,
			new Hold(readsTable("person")),
			async (reader) => {
				const app = await signedInApp(reader);
				const response = await app.request("/api/self");
				expect(response.status).toBe(200);
				return response.json();
			},
			() => deletePerson(ctx, saved.id, { deleteCards: false }, "owner"),
		);
		expect(result).toEqual({ person: personDetailSchema.parse(saved) });
	});

	it("serializes competing bulk adds and refuses the stale editor", async () => {
		const person = await create(personWithTags("Ana", 199));
		const post = (body: unknown) => ({ method: "POST", body: JSON.stringify(body) });
		const answers = await Promise.all(
			["Optics", "Laboratory"].map((name) =>
				client.request(
					"/api/tags/bulk",
					post({
						personIds: [person.id],
						tag: { category: "custom", name },
						action: "add",
					}),
				),
			),
		);
		expect(answers.map((r) => r.status).sort()).toEqual([200, 409]);
		expect(await answers.find((r) => r.status === 409)?.json()).toMatchObject({
			error: { details: { reason: "tag_limit" } },
		});
		const stale = await client.request(`/api/people/${person.id}`, {
			...post({ edit: editFromDetail(person), baseUpdatedAt: person.updatedAt }),
			method: "PUT",
		});
		expect(stale.status).toBe(409);
		expect((await get(person.id)).tags).toHaveLength(200);
	});

	it.each([199, 200, 201])(
		"names the invalid tag field before checking capacity at %i",
		async (n) => {
			const { id } = await create(personWithTags("Ana", Math.min(n, 200)));
			if (n === 201) await insertLegacyTag(runtime.ctx.db, id);
			const base = await get(id);
			const edit = editFromDetail(base);
			edit.tags.push(
				{ name: "Extra", category: "custom", source: "user" },
				{ name: "★", category: "custom", source: "user" },
			);
			const result = await client.request(`${root}/${id}`, {
				method: "PUT",
				body: JSON.stringify({ edit, baseUpdatedAt: base.updatedAt }),
			});
			expect(result.status).toBe(400);
			expect(await result.json()).toMatchObject({
				error: { code: "bad_request", details: { issues: [{ path: `edit.tags.${n + 1}.name` }] } },
			});
			expect(await get(id)).toEqual(base);
		},
	);

	it("names a malformed selected tag ID as invalid input, not as a changed tag", async () => {
		const base = await create(personWithTags("Ana", 1));
		const edit = editFromDetail(base);
		edit.tags.push({ name: "Optics", category: "custom", source: "user", selectedId: "not-an-id" });
		const result = await client.request(`${root}/${base.id}`, {
			method: "PUT",
			body: JSON.stringify({ edit, baseUpdatedAt: base.updatedAt }),
		});
		expect(result.status).toBe(400);
		expect(await result.json()).toMatchObject({
			error: { code: "bad_request", details: { issues: [{ path: "edit.tags.1.selectedId" }] } },
		});
		expect(await get(base.id)).toEqual(base);
	});

	it.each(["renamed", "moved", "deleted", "combined"])(
		"refuses a %s selection without recreating the old name or writing other edits",
		async (action) => {
			const base = await create(personWithTags("Ana", 199));
			const original = { name: "Optics", category: "custom" as const };
			const send = (path: string, body: unknown, method = "POST") =>
				client.request(path, { method, body: JSON.stringify(body) });
			const selected = tagSchema.parse(await (await send("/api/tags", original)).json());
			const path = `/api/tags/${selected.id}`;
			let stored = null;
			if (action === "deleted")
				expect((await client.request(path, { method: "DELETE" })).status).toBe(204);
			else if (action === "combined") {
				const kept = tagSchema.parse(
					await (await send("/api/tags", { ...original, name: "Lab" })).json(),
				);
				expect((await send(`/api/tags/${kept.id}/merge`, { mergedId: selected.id })).status).toBe(
					200,
				);
			} else {
				const update = action === "renamed" ? { name: "Photonics" } : { category: "industry" };
				stored = tagSchema.parse(
					await (await send(path, { ...original, ...update, base: original }, "PUT")).json(),
				);
			}
			const state = async () => ({
				person: await get(base.id),
				vocabulary: await runtime.ctx.db.selectFrom("tag").selectAll().orderBy("id").execute(),
				log: await runtime.ctx.db.selectFrom("change_log").select("id").orderBy("id").execute(),
			});
			const before = await state();
			const edit = editFromDetail(base);
			edit.nickname = "Annie";
			// An earlier typed name must never hide a stale selection during deduplication.
			edit.tags.push(
				{ ...original, source: "user" },
				{ ...original, source: "user", selectedId: selected.id },
			);
			const result = await send(
				`${root}/${base.id}`,
				{ edit, baseUpdatedAt: base.updatedAt },
				"PUT",
			);
			expect(result.status).toBe(409);
			expect(await result.json()).toMatchObject({
				error: {
					code: "conflict",
					details: { reason: "selected_tag_changed", tagId: selected.id, name: "Optics", stored },
				},
			});
			expect(await state()).toEqual(before);
		},
	);

	it("counts distinct links on create and reports tag_limit for a 201st tag", async () => {
		const edit = personWithTags("Ana", 201);
		const refused = await post("", { edit, baseUpdatedAt: null });
		expect(refused.status).toBe(409);
		expect(await refused.json()).toMatchObject({
			error: { code: "conflict", details: { reason: "tag_limit", limit: 200, atLimit: 1 } },
		});
		expect((await list("")).total).toBe(0);
		edit.tags[200] = { name: "GROUP 1", category: "custom", source: "ai" };
		const saved = await create(edit);
		expect(saved.tags).toHaveLength(200);
		expect(saved.tags.find((tag) => tag.name === "Group 1")?.source).toBe("user");
	});

	it("allows edits and reductions above the tag limit but refuses replacements that still exceed it", async () => {
		const { id } = await create(personWithTags("Ana", 200));
		await insertLegacyTag(runtime.ctx.db, id);
		await insertLegacyTag(runtime.ctx.db, id, "Group 202");
		const original = await get(id);
		const put = (base: typeof original, tags: typeof original.tags) =>
			client.request(`${root}/${id}`, {
				method: "PUT",
				body: JSON.stringify({
					baseUpdatedAt: base.updatedAt,
					edit: { ...base, nickname: "Annie", tags },
				}),
			});
		expect((await put(original, original.tags)).status).toBe(200);
		const edited = await get(id);
		expect(edited.nickname).toBe("Annie");
		expect(edited.tags).toEqual(original.tags);
		expect((await put(edited, edited.tags.slice(1))).status).toBe(200);
		const reduced = await get(id);
		expect(reduced.tags).toHaveLength(201);
		const [first] = reduced.tags;
		if (!first) throw new Error("Expected a stored tag");
		const replacement = { ...first, name: "New" };
		const rejected = await put(reduced, [replacement, ...reduced.tags.slice(1)]);
		expect(rejected.status).toBe(409);
		expect(await rejected.json()).toMatchObject({ error: { details: { reason: "tag_limit" } } });
		expect(await get(id)).toEqual(reduced);
		expect((await put(reduced, [...reduced.tags.slice(2), replacement])).status).toBe(200);
		const saved = editFromDetail(await get(id));
		expect(saved.tags).toHaveLength(200);
		expect(saved.tags.map((t) => t.name)).toContain("New");
	});

	it("saves a complete record, searches it and refuses a stale edit with the current version", async () => {
		const original = person({ latin: "Ann Li" });
		const created = await create(original);
		const path = `${root}/${created.id}`;
		const put = (baseUpdatedAt: string, nickname: string) =>
			client.request(path, {
				method: "PUT",
				body: JSON.stringify({ edit: { ...original, nickname }, baseUpdatedAt }),
			});
		const saved = personDetailSchema.parse(await (await put(created.updatedAt, "Annie")).json());
		expect(saved.nickname).toBe("Annie");
		expect(await list("q=Annie")).toMatchObject({
			total: 1,
			items: [{ id: created.id, name: { latin: "Ann Li" } }],
		});
		const stale = await put("2000-01-01T00:00:00.000Z", "Other");
		expect(stale.status).toBe(409);
		expect(await stale.json()).toMatchObject({
			error: { code: "conflict", details: { updatedAt: saved.updatedAt } },
		});
		expect(await get(created.id)).toEqual(saved);
	});

	it("creates once for concurrent deliveries and returns the current contact on retry", async () => {
		const input = { edit: wangDaming(), baseUpdatedAt: null, clientKey: "contact-retry-1" };
		const send = async () => {
			const response = await post("", input);
			expect(response.status).toBe(201);
			return personDetailSchema.parse(await response.json());
		};
		const [first, second] = await Promise.all([send(), send()]);
		expect(second).toEqual(first);
		expect((await list("")).total).toBe(1);
		const updates = await runtime.ctx.db
			.selectFrom("change_log")
			.select("id")
			.where("entity_type", "=", "person")
			.where("action", "=", "create")
			.execute();
		expect(updates).toHaveLength(1);
		await client.request(`${root}/${first.id}`, {
			method: "PUT",
			body: JSON.stringify({
				edit: person({ latin: "Updated" }),
				baseUpdatedAt: first.updatedAt,
				clientKey: "different-key",
			}),
		});
		expect(await send()).toMatchObject({ id: first.id, name: { latin: "Updated" } });
		expect((await post("", { ...input, clientKey: "different-key" })).status).toBe(201);
		expect((await list("")).total).toBe(2);
		expect((await post("", { ...input, clientKey: "short" })).status).toBe(400);
	});

	it("replays a creation when only whitespace trimmed by the schema changes", async () => {
		const input = { edit: wangDaming(), baseUpdatedAt: null, clientKey: "trimmed-tags" };
		const saved = personDetailSchema.parse(await (await post("", input)).json());
		for (const tag of input.edit.tags) tag.name = `  ${tag.name}  `;
		const retry = await post("", input);
		expect(retry.status).toBe(201);
		expect(await retry.json()).toEqual(saved);
		expect((await list("")).total).toBe(1);
	});

	it("fingerprints the parsed creation over sorted keys, so field order never counts", async () => {
		const input = { edit: wangDaming(), baseUpdatedAt: null, clientKey: "sorted-keys" };
		const saved = personDetailSchema.parse(await (await post("", input)).json());
		const order = (value: unknown, keys: (keys: string[]) => string[]): unknown => {
			if (Array.isArray(value)) return value.map((item) => order(item, keys));
			if (value === null || typeof value !== "object") return value;
			const fields = value as Record<string, unknown>;
			return Object.fromEntries(
				keys(Object.keys(fields)).map((key) => [key, order(fields[key], keys)]),
			);
		};
		const canonical = JSON.stringify(
			order(personSaveSchema.parse(input).edit, (keys) => keys.sort()),
		);
		const stored = await runtime.ctx.db
			.selectFrom("person")
			.select("client_key_hash")
			.where("id", "=", saved.id)
			.executeTakeFirstOrThrow();
		expect(stored.client_key_hash).toBe(createHash("sha256").update(canonical).digest("hex"));
		const reversed = await post(
			"",
			order(input, (keys) => keys.reverse()),
		);
		expect(reversed.status).toBe(201);
		expect(await reversed.json()).toEqual(saved);
		expect((await list("")).total).toBe(1);
	});

	async function expectKeyConflict(input: PersonSave, personId: string) {
		const retry = await post("", input);
		expect(retry.status).toBe(409);
		expect(await retry.json()).toMatchObject({
			error: { code: "conflict", details: { reason: "client_key_reused", personId } },
		});
	}

	it("refuses a changed creation document without changing the contact or its history", async () => {
		const input = { edit: wangDaming(), baseUpdatedAt: null, clientKey: "lost-reply" };
		const saved = personDetailSchema.parse(await (await post("", input)).json());
		const changes = () =>
			runtime.ctx.db.selectFrom("change_log").select("id").orderBy("id").execute();
		const before = await changes();

		input.edit.contacts.push(contact("phone", "02 2345 6789"));
		await expectKeyConflict(input, saved.id);
		expect((await list("")).total).toBe(1);
		expect(await get(saved.id)).toEqual(saved);
		expect(await changes()).toEqual(before);
	});

	it("refuses a replay if the stored key has no creation fingerprint", async () => {
		const input = { edit: wangDaming(), baseUpdatedAt: null, clientKey: "missing-hash" };
		const saved = personDetailSchema.parse(await (await post("", input)).json());
		await runtime.ctx.db
			.updateTable("person")
			.set({ client_key_hash: null })
			.where("id", "=", saved.id)
			.execute();
		await expectKeyConflict(input, saved.id);
		expect(await get(saved.id)).toEqual(saved);
	});

	it("links a conflict over reordered roles to the surviving contact after a merge", async () => {
		const input = { edit: wangDaming(), baseUpdatedAt: null, clientKey: "merged-contact" };
		const saved = personDetailSchema.parse(await (await post("", input)).json());
		const kept = await create(person({ latin: "David Wang" }));
		expect((await post(`/${kept.id}/merge`, { mergedId: saved.id })).status).toBe(200);
		input.edit.identities.reverse();
		await expectKeyConflict(input, saved.id);
		expect((await get(saved.id)).id).toBe(kept.id);
	});

	it("releases the client key when the contact is deleted and leaves unkeyed creates independent", async () => {
		const input = { edit: person({ latin: "Same" }), baseUpdatedAt: null };
		const keyed = { ...input, clientKey: "retry-after-deletion" };
		const original = personDetailSchema.parse(await (await post("", keyed)).json());
		expect((await client.request(`${root}/${original.id}`, { method: "DELETE" })).status).toBe(200);
		const replacement = personDetailSchema.parse(await (await post("", keyed)).json());
		expect(replacement.id).not.toBe(original.id);
		await create(input.edit);
		await create(input.edit);
		expect((await list("")).total).toBe(3);
	});

	const traditional = { name: "張偉", org: "臺灣積體電路", tag: "半導體", address: "信義區廣場" };
	const simplified = { name: "张伟", org: "台湾积体电路", tag: "半导体", address: "信义区广场" };
	it.each([
		[traditional, simplified],
		[simplified, traditional],
	])(
		"finds people, organizations, tags and contact text across scripts (%s)",
		async (stored, query) => {
			const saved = await create(
				person(
					{ local: stored.name },
					{
						identities: [identity({ local: stored.org }, [])],
						contacts: [contact("address", stored.address)],
						tags: [{ name: stored.tag, category: "industry", source: "user" }],
					},
				),
			);
			await create(person({ local: "李明" }));
			for (const term of Object.values(query)) {
				expect(await list(`q=${encodeURIComponent(term)}`)).toMatchObject({
					total: 1,
					items: [{ id: saved.id, name: { local: stored.name } }],
				});
			}
			const response = await client.request(
				`/api/organizations?q=${encodeURIComponent(query.org)}`,
			);
			expect(organizationListSchema.parse(await response.json())).toMatchObject({
				total: 1,
				items: [{ name: { local: stored.org } }],
			});
			const clash = await client.request("/api/tags", {
				method: "POST",
				body: JSON.stringify({ name: query.tag, category: "industry" }),
			});
			expect(clash.status).toBe(409);
			expect(await clash.json()).toMatchObject({
				error: { details: { tagId: saved.tags[0]?.id } },
			});
			expect(await get(saved.id)).toMatchObject({
				contacts: [{ value: stored.address }],
				tags: [{ name: stored.tag }],
			});
		},
	);

	it("returns the owner's profile separately and follows archive and restore", async () => {
		expect(await self()).toBeNull();
		const owner = await create(person({ latin: "Owner" }, { isSelf: true }));
		expect(await self()).toEqual(owner);
		expect((await list("")).total).toBe(0);
		expect(personDetailSchema.parse(await (await post(`/${owner.id}/archive`)).json()).status).toBe(
			"archived",
		);
		expect(await self()).toBeNull();
		expect((await list("status=archived&self=only")).items[0]?.id).toBe(owner.id);
		expect(personDetailSchema.parse(await (await post(`/${owner.id}/restore`)).json()).status).toBe(
			"active",
		);
		expect((await self())?.id).toBe(owner.id);
	});

	it("validates and completes only the reminder sent with a contact", async () => {
		const followup = { date: "2026-12-26", note: "Call" };
		const { id } = await create({
			...wangDaming(),
			nextFollowupDate: followup.date,
			nextFollowupNote: followup.note,
		});
		const path = `/${id}/contacted`;
		for (const invalid of [
			{ date: followup.date },
			{ ...followup, date: "2026-02-29" },
			{ note: "Call" },
		]) {
			expect((await post(path, { followup: invalid })).status).toBe(400);
		}
		for (const seen of [null, { ...followup, note: "Call " }, followup]) {
			const response = await post(path, { followup: seen });
			expect(response.status).toBe(200);
			expect(personDetailSchema.parse(await response.json())).toMatchObject({
				id,
				lastContactedDate: "2026-12-27",
				nextFollowupDate: seen === followup ? null : followup.date,
				nextFollowupNote: seen === followup ? "" : followup.note,
			});
		}
	});

	it("records the supplied date, or today in the installation's time zone", async () => {
		const { id } = await create();
		for (const [input, day] of [
			[{ date: "2024-02-29" }, "2024-02-29"],
			[{ date: null }, "2026-12-27"],
			[{}, "2026-12-27"],
		] as const) {
			const response = await post(`/${id}/contacted`, input);
			expect(personDetailSchema.parse(await response.json()).lastContactedDate).toBe(day);
			expect((await get(id)).lastContactedDate).toBe(day);
		}
	});

	it.each([true, false])("erases the person and respects deleteCards=%s", async (deleteCards) => {
		const { ctx } = runtime;
		const card = await createCard(ctx, { front: await renderTestCard() });
		const { personId } = await confirmCard(
			ctx,
			card.id,
			{
				draft: wangFirstCard(),
				personId: null,
				baseUpdatedAt: null,
				isSelf: false,
				relationship: relationship(),
				faceIds: [],
			},
			"owner",
		);
		const path = `${root}/${personId}`;
		const response = await client.request(path, {
			method: "DELETE",
			...(deleteCards ? { body: JSON.stringify({ deleteCards }) } : {}),
		});
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ googleStopped: 0 });
		expect((await client.request(path)).status).toBe(404);
		const after = await client.request(`/api/cards/${card.id}`);
		if (deleteCards) expect(after.status).toBe(404);
		else
			expect(cardSummarySchema.parse(await after.json())).toMatchObject({
				status: "draft",
				personId: null,
			});
	});

	it("opens one duplicate question without changing people, then follows and undoes a merge", async () => {
		const { id: keptId } = await create();
		const { id: mergedId } = await create();
		const scan = await post("/duplicates/scan");
		expect(scan.status).toBe(202);
		const job = duplicateScanSchema.parse(await scan.json());
		expect(job).toMatchObject({ state: "queued", finishedAt: null });
		const worker = createCardWork(runtime.ctx);
		await worker.idle();
		await worker.stop();
		const result = await client.request(`${root}/duplicates/scan?id=${job.id}`);
		expect(duplicateScanSchema.parse(await result.json())).toEqual({
			id: job.id,
			state: "done",
			finishedAt: runtime.ctx.now().toISOString(),
			total: 2,
			scanned: 2,
			opened: 1,
		});
		expect((await list("")).total).toBe(2);
		const events: ServerEvent[] = [];
		const unsubscribe = runtime.ctx.events.subscribe((event) => events.push(event));
		const merged = await (await post(`/${keptId}/merge`, { mergedId })).json();
		unsubscribe();
		expect(events).toEqual([
			{ type: "person", personId: keptId },
			{ type: "person", personId: mergedId },
			{ type: "review" },
		]);
		expect(merged).toEqual({ keptId, mergedId, mergeId: expect.any(String) });
		expect(mergeResultSchema.parse(merged)).toEqual(merged);
		expect((await get(mergedId)).id).toBe(keptId);
		expect((await list("")).total).toBe(1);
		const undone = await post(`/${mergedId}/unmerge`);
		expect(mergeResultSchema.parse(await undone.json())).toEqual({ keptId, mergedId });
		expect((await get(mergedId)).id).toBe(mergedId);
		expect((await list("")).total).toBe(2);
	});

	it("asks for tags once, leaves acceptance to review and stops when the caller leaves", async () => {
		const { id } = await create();
		const path = `/${id}/tag-suggestions`;
		const missing = await post(path);
		expect(missing.status).toBe(409);
		expect(await missing.json()).toMatchObject({ error: { code: "not_configured" } });
		await saveAiSettings(runtime.ctx, {
			provider: "openai",
			apiKey: MOCK_API_KEY,
			baseUrl: mock().url,
			model: "mock-gpt-small",
		});
		const tags = [{ category: "region", name: "Taipei" }];
		const { control } = mock();
		control.enqueue({ value: { tags } });
		const result = tagSuggestionOutcomeSchema.parse(await (await post(path)).json());
		expect(result).toEqual({ personId: id, reviewItemId: expect.any(String), tags });
		expect((await get(id)).tags.map((t) => t.name)).not.toContain("Taipei");
		expect(control.requests).toHaveLength(1);
		control.enqueue({ delayMs: 10000, value: { tags } });
		const controller = new AbortController();
		const pending = client.request(root + path, { method: "POST", signal: controller.signal });
		await waitFor(() => control.requests.length === 2);
		controller.abort();
		expect((await pending).status).toBe(499);
		await waitFor(() => control.requests[1]?.abandoned === true);
	});

	it("reports validation issues before making changes", async () => {
		for (const [method, path, body] of [
			["GET", "?limit=0"],
			["GET", "?contactedFrom=2025-02-29"],
			["POST", "", "{}"],
			["PUT", "/x", "{"],
			["POST", "/x/contacted", '{"date":"2025-02-29"}'],
			["POST", "/x/merge", '{"mergedId":" "}'],
			["DELETE", "/x", '{"deleteCards":"false"}'],
			["DELETE", "/x", "{"],
		] as const) {
			const response = await client.request(root + path, {
				method,
				...(body === undefined ? {} : { body }),
			});
			expect(response.status, path).toBe(400);
			expect(await response.json()).toMatchObject({
				error: {
					details: {
						issues: expect.arrayContaining([
							expect.objectContaining({ message: expect.any(String) }),
						]),
					},
				},
			});
		}
	});

	it("merges roles with a write token and checks the base before merge and owner undo", async () => {
		const p = await create();
		const keptId = p.identities[0]?.id;
		const mergedId = p.identities[1]?.id;
		const roles = `/${p.id}/identities`;
		const merge = `${roles}/${keptId}/merge`;
		const undo = `${roles}/${mergedId}/unmerge`;
		const { ctx } = runtime;
		const { token } = await createApiToken(ctx.db, ctx.now().toISOString(), {
			scope: "write",
			name: "role editor",
		});
		expect((await post(merge, { mergedId })).status).toBe(400);
		expect((await post(merge, { mergedId, baseUpdatedAt: "old" })).status).toBe(409);
		const response = await client.anonymous(root + merge, {
			method: "POST",
			headers: { Authorization: `Bearer ${token}` },
			body: JSON.stringify({ mergedId, baseUpdatedAt: p.updatedAt }),
		});
		expect(response.status).toBe(200);
		const result = roleMergeResultSchema.parse(await response.json());
		expect(result).toMatchObject({ keptId, mergedId, organizationsDiffer: true });
		expect((await get(p.id)).identities).toHaveLength(1);
		expect((await post(undo, { baseUpdatedAt: p.updatedAt })).status).toBe(409);
		expect((await post(undo, { baseUpdatedAt: result.updatedAt })).status).toBe(200);
		const restored = await get(p.id);
		expect(restored.identities).toEqual(p.identities);
		const again = roleMergeResultSchema.parse(
			await (await post(merge, { mergedId, baseUpdatedAt: restored.updatedAt })).json(),
		);
		expect(again.mergeId).toEqual(expect.any(String));
		expect(again.mergeId).not.toBe(result.mergeId);
		// Reloading the first undo link supplies a fresh person version but the original merge id.
		const retry = (mergeId?: string) => post(undo, { baseUpdatedAt: again.updatedAt, mergeId });
		expect((await retry(result.mergeId)).status).toBe(409);
		expect((await retry(again.mergeId)).status).toBe(200);
	});

	const actions = ["contacted", "archive", "restore", "merge", "unmerge", "tag-suggestions"];
	const save = { edit: person({ latin: "Missing" }), baseUpdatedAt: null };
	it("returns 404 on unknown records", async () => {
		const path = `${root}/missing`;
		for (const method of ["GET", "PUT", "DELETE"]) {
			const response = await client.request(path, {
				method,
				...(method === "PUT" ? { body: JSON.stringify(save) } : {}),
			});
			expect(response.status, method).toBe(404);
		}
		for (const action of actions)
			expect((await post(`/missing/${action}`, { mergedId: "other" })).status, action).toBe(404);
	});

	it("lets write tokens start and cancel a scan and read tokens follow it", async () => {
		const path = `${root}/duplicates/scan`;
		const { db, now } = runtime.ctx;
		const token = async (scope: "read" | "write") => ({
			Authorization: `Bearer ${(await createApiToken(db, now().toISOString(), { scope, name: scope })).token}`,
		});
		const reader = await token("read");
		const writer = await token("write");
		expect((await client.anonymous(path, { method: "POST" })).status).toBe(401);
		expect(await (await client.request(path)).json()).toBeNull();
		const start = await client.anonymous(path, { method: "POST", headers: writer });
		expect(start.status).toBe(202);
		const job = duplicateScanSchema.parse(await start.json());
		expect(await (await client.anonymous(path, { headers: reader })).json()).toEqual(job);
		const cancel = `${path}/${job.id}/cancel`;
		expect((await client.anonymous(cancel, { method: "POST", headers: reader })).status).toBe(403);
		const stopped = await client.anonymous(cancel, { method: "POST", headers: writer });
		expect(await stopped.json()).toMatchObject({
			id: job.id,
			state: "cancelled",
			finishedAt: now().toISOString(),
		});
		expect((await client.request(`${path}?id=missing`)).status).toBe(404);
		expect((await post("/duplicates/scan/missing/cancel")).status).toBe(404);
	});

	it("protects all writes, attributes token edits and requires the owner to erase a person", async () => {
		const { ctx } = runtime;
		const token = async (scope: "read" | "write") =>
			(await createApiToken(ctx.db, ctx.now().toISOString(), { scope, name: scope })).token;
		const headers = { Authorization: `Bearer ${await token("read")}` };
		const writer = { Authorization: `Bearer ${await token("write")}` };
		const created = await client.anonymous(root, {
			method: "POST",
			headers: writer,
			body: JSON.stringify(save),
		});
		const { id } = personDetailSchema.parse(await created.json());
		const log = await ctx.db
			.selectFrom("change_log")
			.select("actor")
			.where("entity_id", "=", id)
			.where("action", "=", "create")
			.executeTakeFirstOrThrow();
		expect(log.actor).toBe("token:write");
		const path = `${root}/${id}`;
		for (const [method, url] of [
			["POST", root],
			["PUT", path],
			["DELETE", path],
			["POST", `${root}/duplicates/scan`],
			["POST", `${path}/identities/x/merge`],
			["POST", `${path}/identities/x/unmerge`],
			...actions.map((action) => ["POST", `${path}/${action}`] as const),
		] as const) {
			const response = await client.anonymous(url, { method, headers });
			expect(response.status, url).toBe(403);
			expect(await response.json()).toMatchObject({
				error: { details: { reason: "read_only_token" } },
			});
		}
		const refused = await client.anonymous(path, { method: "DELETE", headers: writer });
		expect(refused.status).toBe(403);
		expect(await refused.json()).toMatchObject({
			error: { details: { reason: "session_required" } },
		});
		expect((await get(id)).id).toBe(id);
	});
});

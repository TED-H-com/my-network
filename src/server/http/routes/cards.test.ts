import { createWriteStream } from "node:fs";
import { join } from "node:path";
import QRCode from "qrcode";
import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
	cardContact,
	draft,
	draftIdentity,
	relationship,
} from "../../../../test/helpers/drafts.ts";
import { embedding, photoBytes, ScriptedFaceEngine } from "../../../../test/helpers/faces.ts";
import { signedInApp, type TestClient } from "../../../../test/helpers/http.ts";
import { renderTestCard } from "../../../../test/helpers/images.ts";
import { insertLegacyTag } from "../../../../test/helpers/legacy-tags.ts";
import { personWithTags, wangDaming } from "../../../../test/helpers/people.ts";
import {
	createTestRuntime,
	duringRead,
	type TestRuntime,
} from "../../../../test/helpers/runtime.ts";
import { Hold, readsTable } from "../../../../test/helpers/staging.ts";
import {
	cardCandidateListSchema,
	cardCaptureResultSchema,
	cardDetachResultSchema,
	cardDetailSchema,
	cardListSchema,
	cardSummarySchema,
	readWaitingResultSchema,
} from "../../../shared/api.ts";
import { confirmPreviewSchema, confirmResultSchema } from "../../../shared/confirm.ts";
import { editFromDetail } from "../../../shared/edit.ts";
import { emptyDraft } from "../../../shared/extraction.ts";
import { fullFrameQuad } from "../../../shared/geometry.ts";
import { newId } from "../../../shared/ids.ts";
import { createApiToken } from "../../auth/tokens.ts";
import { restoreBackup } from "../../backup/index.ts";
import { schemaVersion, writeInstallationBackup } from "../../domain/backup.ts";
import { cardNeighbours } from "../../domain/cards.ts";
import { deletePerson } from "../../domain/lifecycle.ts";
import { getPerson, savePerson } from "../../domain/people.ts";
import { createCardWork } from "../../domain/pipeline.ts";
import { bulkTag } from "../../domain/tags.ts";

function upload(field: string, bytes: Uint8Array): FormData {
	const form = new FormData();
	form.set(field, new Blob([new Uint8Array(bytes)], { type: "image/jpeg" }), "picture.jpg");
	return form;
}

function json(body: unknown, method = "POST"): RequestInit {
	return { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
}

const name = { local: "王大明", latin: "David Wang" };
const contacts = [cardContact("email", "david@example.com"), cardContact("phone", "02-2345-6789")];
const first = draft(name, [
	draftIdentity({ latin: "Example Technology" }, [{ latin: "Chairman" }], { contacts }),
]);
const second = draft(name, [
	draftIdentity({ latin: "Example Foods" }, [{ latin: "Director" }], { contacts }),
]);
const meeting = relationship({ receivedDate: "2026-12-20", occasion: "Taipei", note: "Follow up" });

describe("card HTTP API", () => {
	let runtime: TestRuntime;
	let client: TestClient;
	let engine: ScriptedFaceEngine;
	let front: Buffer;

	beforeEach(async () => {
		engine = new ScriptedFaceEngine();
		runtime = await createTestRuntime({ MYNETWORK_MAX_UPLOAD_MB: "1" }, { faces: engine });
		client = await signedInApp(runtime);
		front = await renderTestCard();
	});
	afterEach(async () => {
		await runtime.dispose();
	});

	async function capture(form = upload("front", front)) {
		const result = await client.request("/api/cards", { method: "POST", body: form });
		expect(result.status).toBe(201);
		return cardCaptureResultSchema.parse(await result.json());
	}

	async function detail(path: string, init?: RequestInit) {
		const result = await client.request(path, init);
		expect(result.status, path).toBe(200);
		return cardDetailSchema.parse(await result.json());
	}

	async function token(scope: "read" | "write") {
		const { ctx } = runtime;
		const result = await createApiToken(ctx.db, ctx.now().toISOString(), { name: scope, scope });
		return { Authorization: `Bearer ${result.token}` };
	}

	async function neighbours(id: string, query = "") {
		const response = await client.request(`/api/cards/${id}/neighbours${query}`);
		expect(response.status).toBe(200);
		return response.json();
	}

	it("bounds both neighbours to one ID in a single read", async () => {
		const { id } = await capture();
		let statement: unknown;
		let reads = 0;
		const db = runtime.ctx.db.withPlugin({
			transformQuery({ node }) {
				statement = node;
				return node;
			},
			async transformResult({ result }) {
				reads++;
				return result;
			},
		});
		await cardNeighbours(db, id, { status: "active" });
		const seek = {
			selection: { node: { kind: "SelectQueryNode", limit: { limit: { value: 1 } } } },
		};
		expect(reads).toBe(1);
		expect(statement).toMatchObject({ kind: "SelectQueryNode", selections: [seek, seek] });
	});

	it("finds the nearest neighbours in list order across pages and tied timestamps", async () => {
		vi.spyOn(runtime.ctx, "now").mockReturnValue(new Date());
		const oldest = await capture();
		expect(await neighbours(oldest.id)).toEqual({ previous: null, next: null });
		const older = await capture();
		const middle = await capture();
		const newer = await capture();
		const newest = await capture();
		expect(oldest.createdAt).toBe(newest.createdAt);
		const ids = [newest.id, newer.id, middle.id, older.id, oldest.id];
		const list = cardListSchema.parse(await (await client.request("/api/cards")).json());
		expect(list.items.map((card) => card.id)).toEqual(ids);
		for (const [i, id] of ids.entries()) {
			expect(await neighbours(id, `?limit=1&cursor=${oldest.id}`)).toEqual({
				previous: ids[i - 1] ?? null,
				next: ids[i + 1] ?? null,
			});
		}
		await detail(`/api/cards/${newer.id}/archive`, { method: "POST" });
		expect((await client.request(`/api/cards/${older.id}`, { method: "DELETE" })).status).toBe(204);
		expect(await neighbours(middle.id)).toEqual({ previous: newest.id, next: oldest.id });
		expect(await neighbours(middle.id, "?status=archived")).toEqual({
			previous: newer.id,
			next: null,
		});
		for (const id of [older.id, newId(), "bad-id"]) {
			const response = await client.request(`/api/cards/${id}/neighbours`);
			expect(response.status).toBe(404);
			expect(await response.json()).toMatchObject({ error: { code: "not_found" } });
		}
	});

	it("filters neighbours even when the current card no longer matches", async () => {
		const next = (await capture()).id;
		const id = (await capture()).id;
		const previous = (await capture()).id;
		const response = await client.request(
			`/api/cards/${id}/confirm`,
			json({
				draft: first,
				personId: null,
				baseUpdatedAt: null,
				isSelf: false,
				relationship: meeting,
				faceIds: [],
			}),
		);
		const { personId } = confirmResultSchema.parse(await response.json());
		expect(await neighbours(id, "?status=draft")).toEqual({ previous, next });
		expect(await neighbours(previous, "?status=draft")).toEqual({ previous: null, next });
		expect(await neighbours(previous, `?personId=${personId}`)).toEqual({
			previous: null,
			next: id,
		});
		for (const filter of [
			`personId=${personId}&status=draft`,
			`personId=${newId()}`,
			`personId=${personId}%00`,
		]) {
			expect(await neighbours(previous, `?${filter}`)).toEqual({ previous: null, next: null });
		}
	});

	it("allows the same readers and filters for neighbours as for the card list", async () => {
		const id = (await capture()).id;
		const path = `/api/cards/${id}/neighbours`;
		expect((await client.anonymous(path)).status).toBe(401);
		for (const scope of ["read", "write"] as const) {
			const response = await client.anonymous(path, { headers: await token(scope) });
			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({ previous: null, next: null });
		}
		for (const query of ["?status=missing", "?personId="]) {
			expect((await client.request(path + query)).status).toBe(400);
		}
	});

	async function snapshot() {
		const { db } = runtime.ctx;
		return {
			cards: await db.selectFrom("card").selectAll().orderBy("id").execute(),
			people: await db.selectFrom("person").selectAll().orderBy("id").execute(),
			review: await db.selectFrom("review_item").selectAll().orderBy("id").execute(),
		};
	}

	async function cardWithTags(n: number) {
		const { ctx } = runtime;
		const edit = personWithTags("Ana", Math.min(n, 200));
		const { id } = await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
		if (n === 201) await insertLegacyTag(ctx.db, id);
		const person = await getPerson(ctx.db, id);
		const cardId = (await capture()).id;
		const path = `/api/cards/${cardId}`;
		const compare = async (...names: string[]) => {
			const tags = names.map((name) => ({ name, category: "custom" as const }));
			const input = { personId: id, isSelf: false, draft: draft(edit.name, [], { tags }) };
			const preview = await client.request(`${path}/preview`, json({ ...input, autoLink: true }));
			const confirm = await client.request(
				`${path}/confirm`,
				json({
					...input,
					baseUpdatedAt: person.updatedAt,
					relationship: relationship(),
					faceIds: [],
				}),
			);
			return { preview, confirm };
		};
		return { person, path, compare };
	}

	it.each([199, 200, 201])(
		"a symbol-only tag gives the same validation answer at %i",
		async (n) => {
			const { person, path, compare } = await cardWithTags(n);
			for (const names of [["★"], ["Other", "★"]]) {
				const { preview, confirm } = await compare(...names);
				for (const response of [preview, confirm]) {
					expect(response.status).toBe(400);
					expect(await response.json()).toMatchObject({
						error: {
							code: "bad_request",
							details: { issues: [{ path: `draft.tags.${names.length - 1}.name` }] },
						},
					});
				}
			}
			expect((await detail(path)).person).toBeNull();
			expect(await getPerson(runtime.ctx.db, person.id)).toEqual(person);
		},
	);

	it.each([199, 200, 201])("equivalent and distinct card additions at %i", async (n) => {
		const { person, path, compare } = await cardWithTags(n);
		const { preview, confirm } = await compare("ＧＲＯＵＰ-１", "Optics", "OPTICS");
		const expected = n === 199 ? 200 : 409;
		for (const r of [preview, confirm]) {
			expect(r.status).toBe(expected);
			if (expected === 409)
				expect(await r.json()).toMatchObject({
					error: { details: { reason: "tag_limit", limit: 200, atLimit: 1 } },
				});
		}
		if (n > 199) {
			expect((await detail(path)).person).toBeNull();
			expect(await getPerson(runtime.ctx.db, person.id)).toEqual(person);
			const retry = await compare("ＧＲＯＵＰ-１");
			expect([retry.preview.status, retry.confirm.status]).toEqual([200, 200]);
		}
		expect((await getPerson(runtime.ctx.db, person.id)).tags).toHaveLength(Math.max(200, n));
	});

	it("reports the tag limit in the preview used by the web and at confirmation", async () => {
		const { ctx } = runtime;
		const edit = personWithTags("Ana", 200);
		const saved = await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
		const path = `/api/cards/${(await capture()).id}`;
		const input = {
			draft: draft(edit.name, [], { tags: [{ name: "Another", category: "custom" }] }),
			personId: saved.id,
			isSelf: false,
		};
		for (const [action, body] of [
			["preview", { ...input, autoLink: true }],
			[
				"confirm",
				{ ...input, baseUpdatedAt: saved.updatedAt, faceIds: [], relationship: relationship() },
			],
		] as const) {
			const response = await client.request(`${path}/${action}`, json(body));
			expect(response.status, action).toBe(409);
			expect(await response.json()).toMatchObject({
				error: { code: "conflict", details: { reason: "tag_limit", limit: 200, atLimit: 1 } },
			});
		}
		expect(await getPerson(ctx.db, saved.id)).toEqual(saved);
	});

	it("previews a no-addition card and opens the editor after legacy restore", async () => {
		const edit = personWithTags("Ana", 200);
		const { id } = await savePerson(runtime.ctx, null, { edit, baseUpdatedAt: null }, "owner");
		const path = `/api/cards/${(await capture()).id}`;
		await insertLegacyTag(runtime.ctx.db, id);
		const file = join(runtime.dataDir, "contacts.zip");
		await writeInstallationBackup(runtime.ctx, createWriteStream(file));
		const fresh = await createTestRuntime();
		onTestFinished(() => fresh.dispose());
		const { ctx } = fresh;
		await restoreBackup(ctx, file, { schemaVersion: schemaVersion(ctx.dialect) });
		const restored = await signedInApp(fresh);
		const person = await getPerson(ctx.db, id);
		expect(person.tags).toHaveLength(201);
		const input = { draft: draft(edit.name, []), personId: id, isSelf: false };
		const preview = await restored.request(`${path}/preview`, json({ ...input, autoLink: true }));
		expect.soft(preview.status).toBe(200);
		const opened = editFromDetail(person);
		expect(opened.tags).toHaveLength(201);
		expect(confirmPreviewSchema.parse(await preview.json()).edit.tags).toEqual(opened.tags);
		const confirm = await restored.request(
			`${path}/confirm`,
			json({
				...input,
				baseUpdatedAt: person.updatedAt,
				faceIds: [],
				relationship: relationship(),
			}),
		);
		expect(confirm.status).toBe(200);
		expect((await getPerson(ctx.db, id)).tags).toEqual(person.tags);
		await bulkTag(ctx, [id], { name: "Group 201", category: "custom" }, "remove", "owner");
		expect(editFromDetail(await getPerson(ctx.db, id)).tags).toHaveLength(200);
	});

	it.each([
		["PUT", "sides/front"],
		["DELETE", "sides/back"],
		["DELETE", "draft"],
	])("reserves %s %s for the owner", async (method, suffix) => {
		const form = upload("front", front);
		form.set("back", new Blob([new Uint8Array(front)]), "back.jpg");
		const { id } = await capture(form);
		const path = `/api/cards/${id}`;
		const saved = await detail(`${path}/draft`, json({ draft: first }, "PUT"));
		const url = `${path}/${suffix}`;
		const init =
			method === "PUT"
				? { method, body: upload("image", await renderTestCard({ lines: ["Replacement"] })) }
				: { method };
		for (const scope of ["read", "write"] as const) {
			const response = await client.anonymous(url, { ...init, headers: await token(scope) });
			expect(response.status, scope).toBe(403);
		}
		expect(await detail(path)).toEqual(saved);
		expect(await detail(url, init)).not.toEqual(saved);
	});

	it.each(["missing", "stale"])(
		"rejects a %s ordinary replacement base without queuing a read",
		async (which) => {
			const { id } = await capture();
			const path = `/api/cards/${id}`;
			const work = createCardWork(runtime.ctx);
			try {
				await work.idle();
			} finally {
				await work.stop();
			}
			await detail(`${path}/draft`, json({ draft: first }, "PUT"));
			const opened = await detail(path);
			const other = await signedInApp(runtime);
			const saved = await other.request(
				`${path}/draft`,
				json({ draft: second, base: opened.draft }, "PUT"),
			);
			expect(saved.status).toBe(200);
			const before = await detail(path);
			expect(before).toMatchObject({ draft: second, extractionStatus: "skipped" });
			const jobs = () => runtime.ctx.db.selectFrom("job").selectAll().orderBy("id").execute();
			const queued = await jobs();
			const base = which === "missing" ? undefined : opened.draft;
			const result = await client.request(`${path}/reprocess`, json({ replaceDraft: true, base }));
			expect(result.status).toBe(409);
			expect(await result.json()).toMatchObject({
				error: { code: "conflict", details: { reason: "draft_changed" } },
			});
			expect(await jobs()).toEqual(queued);
			expect(await detail(path)).toEqual(before);
		},
	);

	it("requires the owner to replace a draft on reprocess but allows a writer to retry", async () => {
		const { id } = await capture();
		const path = `/api/cards/${id}`;
		await detail(`${path}/draft`, json({ draft: first }, "PUT"));
		const before = await snapshot();
		const jobs = () => runtime.ctx.db.selectFrom("job").selectAll().orderBy("id").execute();
		const queued = await jobs();
		for (const scope of ["read", "write"] as const) {
			const headers = await token(scope);
			const reset = await client.request(`${path}/draft`, { method: "DELETE", headers });
			const retry = await client.request(`${path}/reprocess`, {
				...json({ replaceDraft: true }),
				headers,
			});
			expect(retry.status).toBe(403);
			expect(await retry.json()).toEqual(await reset.json());
		}
		expect(await snapshot()).toEqual(before);
		expect(await jobs()).toEqual(queued);
		const headers = await token("write");
		for (const options of [{}, { replaceDraft: false }]) {
			expect(await detail(`${path}/reprocess`, { ...json(options), headers })).toMatchObject({
				draftSource: "owner",
				draft: first,
			});
		}
		// The owner edit stays protected until the requested reading succeeds.
		expect(
			await detail(`${path}/reprocess`, json({ replaceDraft: true, base: first })),
		).toMatchObject({
			draftSource: "owner",
			draft: first,
		});
	});

	it.each(["preview", "confirm", "reset"])(
		"protects a saved correction from stale %s with a card base",
		async (action) => {
			const path = `/api/cards/${(await capture()).id}`;
			const saved = await detail(`${path}/draft`, json({ draft: first }, "PUT"));
			const cardBase = saved.cardBase;
			const input = { draft: first, personId: null, isSelf: false, autoLink: true, cardBase };
			const preview = await client.request(`${path}/preview`, json(input));
			expect(preview.status).toBe(200);
			const seen = confirmPreviewSchema.parse(await preview.json());
			expect(seen.cardBase).toBe(cardBase);
			expect(await detail(path)).toEqual(saved);
			const other = await signedInApp(runtime);
			const corrected = { ...first, sharedContacts: [cardContact("email", "fixed@example.org")] };
			const put = await other.request(
				`${path}/draft`,
				json({ draft: corrected, base: first }, "PUT"),
			);
			expect(put.status).toBe(200);
			const before = await snapshot();
			const response =
				action === "reset"
					? await client.request(`${path}/draft?cardBase=${cardBase}`, { method: "DELETE" })
					: await client.request(
							`${path}/${action}`,
							json({
								...input,
								draft: seen.draft,
								baseUpdatedAt: seen.baseUpdatedAt,
								relationship: meeting,
								faceIds: [],
							}),
						);
			expect(response.status).toBe(409);
			expect((await detail(path)).draft).toEqual(corrected);
			expect(await snapshot()).toEqual(before);
			expect(await response.json()).toMatchObject({
				error: { code: "conflict", details: { cardChanged: true } },
			});
		},
	);

	it("checks the card base independently of the contact, proposed fields and role links", async () => {
		vi.spyOn(runtime.ctx, "now").mockReturnValue(new Date());
		const form = upload("front", front);
		form.set("draft", JSON.stringify(first));
		const path = `/api/cards/${(await capture(form)).id}`;
		const other = `/api/cards/${(await capture(form)).id}`;
		const opened = await detail(path);
		expect((await detail(other)).cardBase).not.toBe(opened.cardBase);
		const target = await client.request(
			`${other}/confirm`,
			json({
				draft: first,
				personId: null,
				baseUpdatedAt: null,
				isSelf: false,
				relationship: meeting,
				faceIds: [],
			}),
		);
		const { personId } = confirmResultSchema.parse(await target.json());
		const input = {
			draft: { ...first, sharedContacts: [cardContact("email", "new@example.org")] },
			personId,
			isSelf: false,
			autoLink: true,
		};
		const preview = async () =>
			confirmPreviewSchema.parse(
				await (await client.request(`${path}/preview`, json(input))).json(),
			);
		const seen = await preview();
		expect(seen.cardBase).toBe(opened.cardBase);
		expect(seen.draft.identities[0]?.identityId).toBeTypeOf("string");
		const confirm = (cardBase: string) =>
			client.request(
				`${path}/confirm`,
				json({
					cardBase,
					draft: seen.draft,
					personId,
					baseUpdatedAt: seen.baseUpdatedAt,
					isSelf: false,
					relationship: meeting,
					faceIds: [],
				}),
			);
		const reject = async (cardBase: string) => {
			const before = await snapshot();
			expect((await confirm(cardBase)).status).toBe(409);
			expect(
				(await client.request(`${path}/draft?cardBase=${cardBase}`, { method: "DELETE" })).status,
			).toBe(409);
			expect(await snapshot()).toEqual(before);
		};
		const changed = await detail(
			`${path}/relationship`,
			json({ ...opened.relationship, note: "Later" }, "PUT"),
		);
		expect(changed.updatedAt).toBe(opened.updatedAt);
		await reject(seen.cardBase);
		const retaken = await detail(`${path}/sides/front`, {
			method: "PUT",
			body: upload("image", await renderTestCard({ lines: ["New picture"] })),
		});
		expect(retaken.imageRev).toBe(changed.imageRev + 1);
		expect(retaken.draft).toEqual(first);
		await reject(changed.cardBase);
		expect((await confirm((await preview()).cardBase)).status).toBe(200);
		expect(await detail(path)).toMatchObject({
			personId,
			draft: seen.draft,
			relationship: meeting,
		});
		expect((await snapshot()).people).toHaveLength(1);
	});

	it("rejects malformed or repeated card bases instead of falling back to legacy writes", async () => {
		const path = `/api/cards/${(await capture()).id}`;
		const before = await detail(`${path}/draft`, json({ draft: first }, "PUT"));
		for (const cardBase of [null, "", "a".repeat(63), "a".repeat(65), "z".repeat(64)]) {
			const body = {
				cardBase,
				draft: second,
				personId: null,
				isSelf: false,
				autoLink: true,
				baseUpdatedAt: null,
				relationship: meeting,
				faceIds: [],
			};
			for (const part of ["preview", "confirm"])
				expect((await client.request(`${path}/${part}`, json(body))).status).toBe(400);
			expect(
				(await client.request(`${path}/draft?cardBase=${cardBase}`, { method: "DELETE" })).status,
			).toBe(400);
		}
		const param = `cardBase=${before.cardBase}`;
		expect(
			(await client.request(`${path}/draft?${param}&${param}`, { method: "DELETE" })).status,
		).toBe(400);
		expect(await detail(path)).toEqual(before);
	});

	it("returns 409 for stale draft and relationship content without changing either", async () => {
		const { id } = await capture();
		const path = `/api/cards/${id}`;
		const opened = await detail(path);
		const saved = await detail(`${path}/draft`, json({ draft: first, base: opened.draft }, "PUT"));
		expect(saved.draft).toEqual(first);
		const updated = await detail(
			`${path}/relationship`,
			json({ ...meeting, base: opened.relationship }, "PUT"),
		);
		expect(updated.relationship).toEqual(meeting);
		for (const [part, body] of [
			["draft", { draft: second, base: opened.draft }],
			["relationship", { ...meeting, note: "Changed", base: opened.relationship }],
		] as const) {
			const response = await client.request(`${path}/${part}`, json(body, "PUT"));
			expect(response.status).toBe(409);
			expect(await response.json()).toMatchObject({
				error: { code: "conflict", message: expect.stringContaining(part) },
			});
		}
		expect(await detail(path)).toEqual(updated);
	});

	it.each(["", "/candidates"])(
		"keeps the candidate summary intact during deletion on GET /cards/:id%s",
		async (suffix) => {
			const { ctx } = runtime;
			const saved = await savePerson(
				ctx,
				null,
				{ edit: wangDaming(), baseUpdatedAt: null },
				"owner",
			);
			const path = `/api/cards/${(await capture()).id}`;
			const draft = await detail(`${path}/draft`, json({ draft: first }, "PUT"));
			expect(draft.candidates[0]?.person.id).toBe(saved.id);
			const result = await duringRead(
				runtime,
				new Hold(readsTable("identity")),
				async (reader) => {
					const app = await signedInApp(reader);
					return (await app.request(path + suffix)).json();
				},
				() => deletePerson(ctx, saved.id, { deleteCards: false }, "owner"),
			);
			expect(result).toMatchObject(
				suffix ? { items: draft.candidates } : { candidates: draft.candidates },
			);
		},
	);

	it("publishes the confirmed person after both archive and permanent deletion", async () => {
		const card = await capture();
		const path = `/api/cards/${card.id}`;
		const response = await client.request(
			`${path}/confirm`,
			json({
				draft: first,
				personId: null,
				baseUpdatedAt: null,
				isSelf: false,
				relationship: meeting,
				faceIds: [],
			}),
		);
		expect(response.status).toBe(200);
		const { personId } = confirmResultSchema.parse(await response.json());
		const events: string[] = [];
		runtime.ctx.events.subscribe((event) => {
			if (event.type === "person") events.push(event.personId);
		});
		expect((await detail(`${path}/archive`, { method: "POST" })).status).toBe("archived");
		expect(events).toEqual([personId]);
		expect((await detail(`${path}/restore`, { method: "POST" })).status).toBe("confirmed");
		events.length = 0;
		expect((await client.request(path, { method: "DELETE" })).status).toBe(204);
		expect(events).toEqual([personId]);
	});

	it("links a capture but keeps only the text if the introducer no longer exists", async () => {
		const { ctx } = runtime;
		const { id } = await savePerson(
			ctx,
			null,
			{ edit: personWithTags("Test Guide", 0), baseUpdatedAt: null },
			"owner",
		);
		const linked = { ...meeting, introducerPersonId: id, introducerText: "Workshop guide" };
		const form = upload("front", front);
		form.set("relationship", JSON.stringify(linked));
		form.set("clientKey", "guide-capture");
		const card = await capture(form);
		expect(card).not.toHaveProperty("introducerCleared");
		form.set("relationship", JSON.stringify({ ...linked, introducerPersonId: "invalid" }));
		const retry = await client.request("/api/cards", { method: "POST", body: form });
		expect(retry.status).toBe(400);
		form.delete("clientKey");
		form.set("relationship", JSON.stringify(linked));
		const path = `/api/cards/${card.id}`;
		expect(await detail(path)).toMatchObject({ relationship: linked, introducer: { id } });
		await deletePerson(ctx, id, { deleteCards: false }, "owner");
		const cleared = { relationship: { ...linked, introducerPersonId: null }, introducer: null };
		expect(await detail(path)).toMatchObject(cleared);
		const late = await capture(form);
		expect(late.introducerCleared).toBe(true);
		expect(await detail(`/api/cards/${late.id}`)).toMatchObject(cleared);
		form.set("draft", JSON.stringify(first));
		form.set("relationship", JSON.stringify({ ...linked, introducerPersonId: card.id }));
		expect((await capture(form)).introducerCleared).toBe(true);
		const edit = await client.request(`${path}/relationship`, json(linked, "PUT"));
		expect(edit.status).toBe(400);
		expect(await edit.json()).toMatchObject({
			error: { code: "bad_request", message: "The introducer does not exist" },
		});
		expect(await detail(path)).toMatchObject(cleared);
	});

	it("rejects a malformed introducer on capture and the holder on a relationship edit", async () => {
		const form = upload("front", front);
		form.set("relationship", JSON.stringify({ ...meeting, introducerPersonId: "not-an-id" }));
		const invalid = await client.request("/api/cards", { method: "POST", body: form });
		expect(invalid.status).toBe(400);
		const card = await capture();
		expect(card).not.toHaveProperty("introducerCleared");
		const path = `/api/cards/${card.id}`;
		const response = await client.request(
			`${path}/confirm`,
			json({
				draft: first,
				personId: null,
				baseUpdatedAt: null,
				isSelf: false,
				relationship: meeting,
				faceIds: [],
			}),
		);
		const { personId } = confirmResultSchema.parse(await response.json());
		const edit = await client.request(
			`${path}/relationship`,
			json({ ...meeting, introducerPersonId: personId }, "PUT"),
		);
		expect(edit.status).toBe(400);
		expect(await edit.json()).toMatchObject({
			error: { code: "bad_request", message: "A person cannot be their own introducer" },
		});
		expect((await detail(path)).relationship).toEqual(meeting);
	});

	it("captures both sides, portrait and meeting once even when a client retries", async () => {
		const form = upload("front", front);
		form.set(
			"back",
			new Blob([new Uint8Array(await renderTestCard({ lines: ["Back"] }))]),
			"back.jpg",
		);
		form.set("portrait", new Blob([new Uint8Array(await photoBytes())]), "person.jpg");
		form.set("relationship", JSON.stringify(meeting));
		form.set("clientKey", "capture-from-phone");
		const card = await capture(form);
		expect(card).toMatchObject({ processStatus: "queued", receivedDate: meeting.receivedDate });
		expect(card.images.map((image) => image.side)).toEqual(["front", "back"]);
		const retry = await client.request("/api/cards", { method: "POST", body: form });
		expect(retry.status).toBe(200);
		expect(await retry.json()).toEqual(card);
		const list = await client.request("/api/cards?status=draft&limit=1");
		expect(cardListSchema.parse(await list.json())).toEqual({ items: [card], nextCursor: null });
		const path = `/api/cards/${card.id}`;
		expect(await detail(path)).toMatchObject({
			relationship: meeting,
			photos: [{ cardId: card.id, personId: null }],
			codes: [],
			draftSource: "none",
		});
		const updated = relationship({ occasion: "  Later  ", introducerText: "Lin" });
		expect((await detail(`${path}/relationship`, json(updated, "PUT"))).relationship).toEqual({
			...updated,
			occasion: "Later",
		});
	});

	it("prepares a capture offline, reviews two cards and confirms one person with both roles and faces", async () => {
		const work = createCardWork(runtime.ctx, { retryDelayMs: () => 0, pollMs: 60_000 });
		const vector = embedding({ 1: 1 });
		const reader = await token("read");
		await work.start();
		try {
			let personId: string | null = null;
			const cardIds: string[] = [];
			const faces: string[] = [];
			for (const input of [first, second]) {
				engine.next();
				engine.next({ vector });
				const form = upload(
					"front",
					await renderTestCard({
						lines: [name.latin, input.identities[0]?.organization.latin ?? ""],
					}),
				);
				form.set("portrait", new Blob([new Uint8Array(await photoBytes())]), "person.jpg");
				const card = await capture(form);
				cardIds.push(card.id);
				const path = `/api/cards/${card.id}`;
				await work.idle();
				const prepared = await detail(path);
				expect(prepared).toMatchObject({
					processStatus: "ready",
					extractionStatus: "skipped",
					draft: emptyDraft(),
				});
				expect(prepared.images[0]?.croppedSha).toBeTypeOf("string");
				const faceId = prepared.photos[0]?.faces[0]?.id;
				if (faceId === undefined) throw new Error("Expected a portrait face");
				faces.push(faceId);
				const saved = await detail(`${path}/draft`, json({ draft: input }, "PUT"));
				expect(saved).toMatchObject({ draft: input, draftSource: "owner" });
				const response = await client.request(`${path}/candidates`);
				const { items } = cardCandidateListSchema.parse(await response.json());
				expect(items).toEqual(saved.candidates);
				if (personId === null) expect(items).toEqual([]);
				else {
					expect(items).toMatchObject([
						{
							personId,
							person: { name },
							strength: "likely",
							faceSimilarity: 1,
							reasons: expect.arrayContaining(["name", "email", "phone", "face"]),
						},
					]);
				}
				const previewInput = { draft: saved.draft, personId, isSelf: false, autoLink: true };
				const before = await snapshot();
				const previewResponse = await client.anonymous(`${path}/preview`, {
					...json(previewInput),
					headers: reader,
				});
				expect(previewResponse.status).toBe(200);
				const preview = confirmPreviewSchema.parse(await previewResponse.json());
				expect(preview.edit.identities).toHaveLength(cardIds.length);
				expect(preview.personId).toBe(personId);
				expect(await snapshot()).toEqual(before);
				const confirm = {
					draft: preview.draft,
					personId,
					baseUpdatedAt: preview.baseUpdatedAt,
					isSelf: false,
					relationship: meeting,
					faceIds: [faceId],
				};
				if (personId !== null) {
					const missing = await client.request(
						`${path}/confirm`,
						json({ ...confirm, baseUpdatedAt: null }),
					);
					expect(missing.status).toBe(400);
					const stale = await client.request(
						`${path}/confirm`,
						json({ ...confirm, baseUpdatedAt: "stale" }),
					);
					expect(stale.status).toBe(409);
				}
				const confirmed = await client.request(`${path}/confirm`, json(confirm));
				expect(confirmed.status).toBe(200);
				const result = confirmResultSchema.parse(await confirmed.json());
				expect(result.created).toBe(personId === null);
				if (personId !== null) expect(result.personId).toBe(personId);
				personId = result.personId;
				expect(await detail(path)).toMatchObject({
					status: "confirmed",
					personId,
					relationship: meeting,
					photos: [{ personId, faces: [{ id: faceId, personId }] }],
				});
				expect((await client.request(`${path}/draft`, json({ draft: input }, "PUT"))).status).toBe(
					409,
				);
				expect((await client.request(`${path}/confirm`, json(confirm))).status).toBe(409);
			}
			if (personId === null) throw new Error("Expected a confirmed person");
			const stored = await getPerson(runtime.ctx.db, personId);
			expect(stored.cards).toHaveLength(2);
			expect(stored.faces.map((face) => face.id).sort()).toEqual(faces.sort());
			expect(stored.identities).toHaveLength(2);
			expect(stored.identities).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						cardIds: [cardIds[0]],
						organization: expect.objectContaining({ name: first.identities[0]?.organization }),
					}),
					expect.objectContaining({
						cardIds: [cardIds[1]],
						organization: expect.objectContaining({ name: second.identities[0]?.organization }),
					}),
				]),
			);
			const detached = await client.request(
				`/api/cards/${cardIds[1]}/detach`,
				json({ removeAdded: true }),
			);
			expect(cardDetachResultSchema.parse(await detached.json())).toEqual({
				personId,
				personRemoved: false,
			});
			expect((await getPerson(runtime.ctx.db, personId)).identities).toHaveLength(1);
			expect(await detail(`/api/cards/${cardIds[1]}`)).toMatchObject({
				status: "draft",
				personId: null,
			});
		} finally {
			await work.stop();
		}
	});

	it("adds, replaces, adjusts and removes pictures and queues each revision", async () => {
		const card = await capture();
		const path = `/api/cards/${card.id}/sides`;
		const picture = await renderTestCard({ lines: ["New side"] });
		const add = await detail(`${path}/back`, { method: "PUT", body: upload("image", picture) });
		expect(add.images.map((image) => image.side)).toEqual(["front", "back"]);
		const replace = await detail(`${path}/front`, {
			method: "PUT",
			body: upload("image", picture),
		});
		expect(replace.images[0]?.originalSha).not.toBe(card.images[0]?.originalSha);
		const adjust = { quad: fullFrameQuad(800, 500), rotation: 90 };
		const adjusted = await detail(`${path}/front/adjust`, json(adjust));
		expect(adjusted.images[0]).toMatchObject({ ...adjust, cropMethod: "manual" });
		const removed = await detail(`${path}/back`, { method: "DELETE" });
		expect(removed.images).toEqual([adjusted.images[0]]);
		expect(removed).toMatchObject({ imageRev: 4, processStatus: "queued" });
		expect((await client.request(`${path}/back`, { method: "DELETE" })).status).toBe(404);
		expect((await client.request(`${path}/front`, { method: "DELETE" })).status).toBe(404);
		const jobs = await runtime.ctx.db
			.selectFrom("job")
			.select("id")
			.where("kind", "=", "card.prepare")
			.execute();
		expect(jobs).toHaveLength(5);
	});

	it("queues skipped readings once and restores QR data when the owner resets the draft", async () => {
		const text = "BEGIN:VCARD\r\nVERSION:3.0\r\nFN:David Wang\r\nEND:VCARD";
		const code = await QRCode.toBuffer(text, { width: 250 });
		const picture = await sharp(front)
			.composite([{ input: code, left: 630, top: 245 }])
			.jpeg()
			.toBuffer();
		const card = await capture(upload("front", picture));
		const path = `/api/cards/${card.id}`;
		const work = createCardWork(runtime.ctx, { retryDelayMs: () => 0, pollMs: 60_000 });
		await work.start();
		try {
			await work.idle();
		} finally {
			await work.stop();
		}
		const prepared = await detail(path);
		expect(prepared).toMatchObject({
			draftSource: "qr",
			codes: [{ text }],
			name: { latin: "David Wang" },
		});
		for (const queued of [1, 0]) {
			const response = await client.request(
				"/api/cards/read-waiting",
				json({ includeFailed: false }),
			);
			expect(readWaitingResultSchema.parse(await response.json())).toEqual({ queued });
		}
		await detail(`${path}/draft`, json({ draft: first }, "PUT"));
		expect(await detail(`${path}/reprocess`, json({}))).toMatchObject({
			extractionStatus: "pending",
			draftSource: "owner",
			draft: first,
		});
		expect(
			await detail(`${path}/reprocess`, json({ replaceDraft: true, base: first })),
		).toMatchObject({
			draftSource: "owner",
			draft: first,
		});
		expect(await detail(`${path}/draft`, { method: "DELETE" })).toMatchObject({
			draftSource: "qr",
			draft: prepared.draft,
		});
		const stale = await client.request(
			`${path}/reprocess`,
			json({ replaceDraft: true, base: first }),
		);
		expect(stale.status).toBe(409);
		expect(await stale.json()).toMatchObject({ error: { details: { reason: "draft_changed" } } });
	});

	it("enforces scopes and records the caller when capturing, archiving, restoring and deleting", async () => {
		const read = await token("read");
		const write = await token("write");
		const result = await client.anonymous("/api/cards", {
			method: "POST",
			headers: write,
			body: upload("front", front),
		});
		const card = cardSummarySchema.parse(await result.json());
		const path = `/api/cards/${card.id}`;
		expect(
			(await client.anonymous(`${path}/archive`, { method: "POST", headers: read })).status,
		).toBe(403);
		const archived = await client.anonymous(`${path}/archive`, { method: "POST", headers: write });
		expect(cardDetailSchema.parse(await archived.json()).status).toBe("archived");
		const changes = () =>
			runtime.ctx.db
				.selectFrom("change_log")
				.select(["actor", "action"])
				.where("entity_id", "=", card.id)
				.orderBy("id")
				.execute();
		expect(await changes()).toEqual([
			{ actor: "token:write", action: "create" },
			{ actor: "token:write", action: "archive" },
		]);
		expect((await client.request(`${path}/reprocess`, json({}))).status).toBe(409);
		expect(
			(await client.anonymous(`${path}/restore`, { method: "POST", headers: read })).status,
		).toBe(403);
		const restored = await client.anonymous(`${path}/restore`, { method: "POST", headers: write });
		expect(restored.status).toBe(200);
		expect(cardDetailSchema.parse(await restored.json()).status).toBe("draft");
		expect((await changes()).at(-1)).toEqual({ actor: "token:write", action: "restore" });
		expect((await client.anonymous(path, { method: "DELETE", headers: write })).status).toBe(403);
		expect((await client.request(path, { method: "DELETE" })).status).toBe(204);
		expect((await client.request(path)).status).toBe(404);
		expect(await changes()).toEqual([{ actor: "owner", action: "delete" }]);
	});

	it("rejects bad forms, malformed relationships, invalid files and oversized uploads", async () => {
		const send = async (body: FormData) => client.request("/api/cards", { method: "POST", body });
		for (const [key, value] of [
			["front", "string"],
			["back", ""],
			["portrait", new Blob([])],
			["clientKey", "short"],
			["relationship", "{"],
			["relationship", "{}"],
			["relationship", new Blob(["{}"])],
		] as const) {
			const form = upload("front", front);
			form.set(key, value);
			expect((await send(form)).status, key).toBe(400);
		}
		expect((await send(new FormData())).status).toBe(400);
		expect((await send(upload("front", new Uint8Array([1, 2])))).status).toBe(415);
		expect((await client.request("/api/cards", json({}))).status).toBe(415);
		const malformed = await client.request("/api/cards", {
			method: "POST",
			headers: { "Content-Type": "multipart/form-data" },
			body: "broken",
		});
		expect(malformed.status).toBe(400);
		const oversized = await send(
			upload("front", new Uint8Array(runtime.config.maxUploadBytes + 1)),
		);
		expect(oversized.status).toBe(413);
		expect(await oversized.json()).toMatchObject({ error: { code: "payload_too_large" } });
		expect(cardListSchema.parse(await (await client.request("/api/cards")).json()).items).toEqual(
			[],
		);
	});

	it("validates the query, side, geometry and JSON bodies and distinguishes missing cards", async () => {
		const { id } = await capture();
		const path = `/api/cards/${id}`;
		expect((await client.request("/api/cards?limit=0")).status).toBe(400);
		expect(
			(await client.request("/api/cards/read-waiting", json({ includeFailed: "yes" }))).status,
		).toBe(400);
		expect(
			(await client.request(`${path}/sides/top`, { method: "PUT", body: upload("image", front) }))
				.status,
		).toBe(400);
		expect(
			(await client.request(`${path}/sides/back`, { method: "PUT", body: new FormData() })).status,
		).toBe(400);
		expect(
			(
				await client.request(
					`${path}/sides/front/adjust`,
					json({ quad: fullFrameQuad(2, 2), rotation: 0 }),
				)
			).status,
		).toBe(400);
		for (const suffix of ["preview", "confirm", "detach", "sides/front/adjust"]) {
			expect((await client.request(`${path}/${suffix}`, json({}))).status, suffix).toBe(400);
		}
		for (const suffix of ["draft", "relationship"]) {
			expect((await client.request(`${path}/${suffix}`, json({}, "PUT"))).status).toBe(400);
		}
		expect((await client.request(`${path}/reprocess`, { method: "POST", body: "{" })).status).toBe(
			400,
		);
		for (const suffix of ["", "/candidates"]) {
			expect((await client.request(`/api/cards/missing${suffix}`)).status).toBe(404);
		}
		expect(
			(await client.request("/api/cards/missing/draft", json({ draft: first }, "PUT"))).status,
		).toBe(404);
	});
});

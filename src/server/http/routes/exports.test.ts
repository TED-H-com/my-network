import { once } from "node:events";
import { setImmediate as nextTurn } from "node:timers/promises";
import { serve } from "@hono/node-server";
import { afterEach, beforeEach, expect, it } from "vitest";
import { embedding, insertFace, insertPhoto } from "../../../../test/helpers/faces.ts";
import { signedInApp, type TestClient } from "../../../../test/helpers/http.ts";
import {
	contact,
	everyWord,
	identity,
	ouyang,
	PRIVATE,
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
import { calendarFeedCreatedSchema, personListSchema } from "../../../shared/api.ts";
import { newId } from "../../../shared/ids.ts";
import { createApiToken } from "../../auth/tokens.ts";
import { chunk } from "../../db/util.ts";
import { archivePerson, deletePerson } from "../../domain/lifecycle.ts";
import { mergePeople } from "../../domain/merge.ts";
import { getPerson, markContacted, savePerson } from "../../domain/people.ts";
import { applyPersonEdit } from "../../domain/person-edit.ts";
import { toCsv } from "../../export/csv.ts";
import { parseJsonExport } from "../../export/json.ts";
import { parseVCards } from "../../export/vcard.ts";
import { parseImportFile } from "../../import/index.ts";
import { createLogger } from "../../log.ts";

let runtime: TestRuntime;
let client: TestClient;
const now = () => new Date("2026-12-31T18:00:00Z");
beforeEach(async () => {
	runtime = await createTestRuntime(
		{ MYNETWORK_TIME_ZONE: "Asia/Taipei", MYNETWORK_PUBLIC_URL: "https://cards.example/" },
		{ now },
	);
	client = await signedInApp(runtime);
});
afterEach(async () => runtime.dispose());

async function bearer(scope: "read" | "write") {
	const { token } = await createApiToken(runtime.ctx.db, now().toISOString(), {
		name: scope,
		scope,
	});
	return { Authorization: `Bearer ${token}` };
}

it("requires the thirteenth word in both the contact list and the exported IDs", async () => {
	const add = (local: string) =>
		savePerson(runtime.ctx, null, { edit: person({ local }), baseUpdatedAt: null }, "owner");
	const wanted = await add(everyWord.query);
	await add(everyWord.other);
	const q = encodeURIComponent(everyWord.query);
	const list = personListSchema.parse(await (await client.request(`/api/people?q=${q}`)).json());
	const json = await (await client.request(`/api/export/contacts.json?q=${q}`)).text();
	expect({
		found: list.items.map((p) => p.id),
		exported: parseJsonExport(json).people.map((p) => p.id),
	}).toEqual({ found: [wanted.id], exported: [wanted.id] });
});

it("serves all download formats to a read token with local dates and a single CSV BOM", async () => {
	const saved = await savePerson(
		runtime.ctx,
		null,
		{ edit: wangDaming(), baseUpdatedAt: null },
		"owner",
	);
	const headers = await bearer("read");
	const role = saved.identities[0]?.id;
	const base = `/api/people/${saved.id}`;
	for (const [path, type] of [
		["/api/export/contacts.vcf?layout=identity&version=4.0", "text/vcard; charset=utf-8"],
		["/api/export/contacts.csv?q=wang", "text/csv; charset=utf-8"],
		["/api/export/google.csv?prefer=latin", "text/csv; charset=utf-8"],
		[`/api/export/contacts.json?ids=${saved.id}`, "application/json"],
		[`${base}/contact.vcf?extension=android`, "text/vcard; charset=utf-8"],
		[`${base}/identities/${role}/contact.vcf`, "text/vcard; charset=utf-8"],
	] as const) {
		expect((await client.anonymous(path)).status).toBe(401);
		const response = await client.anonymous(path, { headers });
		expect(response.status).toBe(200);
		const ext = path.split("?")[0]?.split(".").at(-1);
		expect(response.headers.get("content-type")).toBe(type);
		expect(response.headers.get("content-disposition")).toBe(
			`attachment; filename="my-network-20270101.${ext}"`,
		);
		expect(response.headers.get("cache-control")).toBe("no-store");
		expect(response.headers.get("X-Export-Left-Out")).toBe(path.includes("?ids=") ? "0" : null);
		const bytes = Buffer.from(await response.arrayBuffer());
		if (path.startsWith("/api/export/")) {
			const url = new URL(path, "http://localhost");
			const body = {
				...Object.fromEntries(url.searchParams),
				...(url.searchParams.has("ids") ? { ids: [saved.id] } : {}),
			};
			const posted = await client.anonymous(url.pathname, {
				method: "POST",
				headers: { ...headers, "Content-Type": "application/json" },
				body: JSON.stringify(body),
			});
			expect(posted.status).toBe(200);
			for (const key of ["content-type", "content-disposition", "cache-control"])
				expect(posted.headers.get(key)).toBe(response.headers.get(key));
			expect(Buffer.from(await posted.arrayBuffer()).equals(bytes)).toBe(true);
		}
		const text = bytes.toString();
		if (ext === "csv") {
			expect(text.startsWith("\uFEFF")).toBe(true);
			expect(text.match(/\uFEFF/g)).toHaveLength(1);
			expect(parseImportFile(bytes).contacts).toHaveLength(1);
			if (path.includes("google")) expect(text).toContain("David Wang 王大明");
		} else if (ext === "json") {
			expect(parseJsonExport(text).people).toEqual([saved]);
		} else if (path.includes("layout=identity")) {
			expect(parseVCards(text)).toMatchObject([{ version: "4.0" }, { version: "4.0" }]);
		} else if (path.includes("/identities/")) {
			expect(parseVCards(text)).toMatchObject([
				{ version: "3.0", uid: "", phones: [{ value: "+886223456789" }] },
			]);
			expect(text).not.toContain("台灣範例產業協會");
		} else {
			expect(text).toContain("+886223456789p123");
			expect(parseVCards(text)[0]?.note).toContain("台灣範例產業協會");
		}
	}
});

function addContact(latin: string, isSelf = false) {
	return savePerson(
		runtime.ctx,
		null,
		{ edit: person({ latin }, { isSelf }), baseUpdatedAt: null },
		"owner",
	);
}

it.each(["contacts.vcf", "contacts.csv", "contacts.json", "google.csv"])(
	"exports an archived selection including the owner's profile in %s",
	async (file) => {
		const other = await addContact("Archive Test");
		const profile = await addContact("Profile Test", true);
		const active = await addContact("Active Test");
		await archivePerson(runtime.ctx, other.id, "owner");
		await archivePerson(runtime.ctx, profile.id, "owner");
		const response = await client.request(`/api/export/${file}`, {
			method: "POST",
			body: JSON.stringify({
				ids: [other.id, profile.id, active.id],
				status: "archived",
				self: "include",
			}),
		});
		expect(response.status).toBe(200);
		expect(response.headers.get("X-Export-Left-Out")).toBe("1");
		const text = await response.text();
		expect(text).toContain("Archive Test");
		expect(text).toContain("Profile Test");
		expect(text).not.toContain("Active Test");
	},
);

it("counts deleted and merged IDs once without substituting the keeper", async () => {
	const saved = await addContact("Selected Test");
	const keeper = await addContact("Keeper Test");
	const merged = await addContact("Merged Test");
	const deleted = await addContact("Deleted Test");
	await mergePeople(runtime.ctx, keeper.id, merged.id, "owner");
	await deletePerson(runtime.ctx, deleted.id, { deleteCards: false }, "owner");
	const ids = [saved.id, merged.id, deleted.id, saved.id, merged.id];
	const response = await client.request("/api/export/contacts.json", {
		method: "POST",
		body: JSON.stringify({ ids }),
	});
	expect(response.headers.get("X-Export-Left-Out")).toBe("2");
	expect(parseJsonExport(await response.text()).people).toEqual([saved]);
});

it("counts excluded contacts even for an empty vCard download", async () => {
	const profile = await addContact("My Profile", true);
	const path = `/api/export/contacts.vcf?ids=${profile.id},unknown`;
	const response = await client.request(path);
	expect(response.headers.get("X-Export-Left-Out")).toBe("2");
	expect(await response.text()).toBe("");
	const only = await client.request(`${path}&self=only`);
	expect(only.headers.get("X-Export-Left-Out")).toBe("1");
	expect(await only.text()).toContain("My Profile");
});

it.each(["contacts.json", "contacts.csv", "contact.vcf"])(
	"keeps the complete contact in %s when deleted after the base row is read",
	async (file) => {
		const { ctx } = runtime;
		const edit = personWithTags("Ana", 1);
		edit.contacts = [contact("email", "ana@example.org")];
		const saved = await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
		const single = file === "contact.vcf";
		const path = single ? `/api/people/${saved.id}/contact.vcf` : `/api/export/${file}`;
		// The first person query counts selection matches or resolves a single id.
		let reads = 0;
		const hold = new Hold((node) => readsTable("person")(node) && ++reads === 2);
		const { response, body } = await duringRead(
			runtime,
			hold,
			async (reader) => {
				const app = await signedInApp(reader);
				const response =
					file === "contacts.csv"
						? await app.request(path, { method: "POST", body: JSON.stringify({ ids: [saved.id] }) })
						: await app.request(single ? path : `${path}?ids=${saved.id}`);
				return { response, body: Buffer.from(await response.arrayBuffer()).toString() };
			},
			() => deletePerson(ctx, saved.id, { deleteCards: false }, "owner"),
		);
		expect(response.status).toBe(200);
		expect(response.headers.get("X-Export-Left-Out")).toBe(single ? null : "0");
		if (file === "contacts.json") expect(parseJsonExport(body).people).toEqual([saved]);
		else if (file === "contacts.csv") expect(body).toBe(toCsv([saved]));
		else {
			expect(body).toContain("ana@example.org");
			expect(body).toContain("Group 1");
		}
	},
);

it("rejects a stream whose selection shrinks after the headers are sent", async () => {
	const saved = await addContact("Changing Test");
	// JSON yields the envelope before loading the first batch.
	const response = await client.request(`/api/export/contacts.json?ids=${saved.id}`);
	expect(response.headers.get("X-Export-Left-Out")).toBe("0");
	await archivePerson(runtime.ctx, saved.id, "owner");
	await expect(response.text()).rejects.toMatchObject({ code: "conflict" });
});

it("keeps relationship data and historical details out of public 4.0 downloads, including the single role default", async () => {
	const edit = ouyang();
	const role = edit.identities[0];
	if (!role) throw new Error("Missing role");
	role.contacts.push(contact("email", "retired@example.com", { status: "retired" }));
	role.titles.push({ id: null, title: { local: "前任", latin: "Former" }, isCurrent: false });
	const saved = await savePerson(runtime.ctx, null, { edit, baseUpdatedAt: null }, "owner");
	const roleUrl = `/api/people/${saved.id}/identities/${saved.identities[0]?.id}/contact.vcf?version=4.0`;
	for (const path of [roleUrl, "/api/export/contacts.vcf?version=4.0&audience=public"]) {
		const text = await (await client.request(path)).text();
		expect(parseVCards(text)).toMatchObject([
			{
				version: "4.0",
				uid: "",
				rev: "",
				phones: [{ value: saved.identities[0]?.contacts[0]?.normalized }],
			},
		]);
		for (const secret of [
			saved.id,
			PRIVATE.followupNote,
			PRIVATE.note,
			PRIVATE.nickname,
			PRIVATE.email,
			PRIVATE.roleNote,
			"客戶",
			"retired@example.com",
			"X-MYNETWORK-",
			"Former",
		])
			expect(text).not.toContain(secret);
	}
	expect(await (await client.request(`${roleUrl}&audience=owner`)).text()).toContain(PRIVATE.email);
});

it("rejects malformed selections and options before sending a download", async () => {
	for (const path of [
		"contacts.vcf?version=2.1",
		"contacts.vcf?photos=yes",
		"google.csv?prefer=en",
		"contacts.json?ids=",
		"contacts.csv?ids=a,,b",
		`contacts.csv?ids=${Array(5001).fill("x").join(",")}`,
	]) {
		expect((await client.request(`/api/export/${path}`)).status).toBe(400);
	}
	expect((await client.request("/api/people/unknown/contact.vcf")).status).toBe(404);
	const saved = await savePerson(
		runtime.ctx,
		null,
		{ edit: ouyang(), baseUpdatedAt: null },
		"owner",
	);
	expect(
		(await client.request(`/api/people/${saved.id}/identities/unknown/contact.vcf`)).status,
	).toBe(404);
});

// 1000 IDs span three query chunks of 400 (the last one partial) and are far too many for a URL.
it("exports 1000 selected IDs in order through a real HTTP server", async () => {
	const { ctx } = runtime;
	const ids: string[] = [];
	await ctx.db.transaction().execute(async (tx) => {
		for (let i = 0; i < 1001; i++) {
			const { personId } = await applyPersonEdit(
				tx,
				now().toISOString(),
				null,
				person({ latin: `Person ${i}` }),
				{ actor: "owner", action: "create", defaultRegion: "TW" },
			);
			if (i !== 500) ids.push(personId);
		}
	});
	ids.reverse();
	const server = serve({ hostname: "127.0.0.1", port: 0, fetch: client.app.fetch });
	try {
		await once(server, "listening");
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("Missing HTTP listener");
		const response = await fetch(`http://127.0.0.1:${address.port}/api/export/contacts.json`, {
			method: "POST",
			headers: { ...(await bearer("read")), "Content-Type": "application/json" },
			body: JSON.stringify({ ids }),
		});
		expect(response.status).toBe(200);
		expect(response.headers.get("X-Export-Left-Out")).toBe("0");
		expect(parseJsonExport(await response.text()).people.map((p) => p.id)).toEqual(ids);
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
}, 120_000);

it("requires an array of 1 to 5000 nonempty IDs in POST selections", async () => {
	for (const ids of ["a,b", [], [""], [1], Array(5001).fill("a")]) {
		const response = await client.request("/api/export/contacts.csv", {
			method: "POST",
			body: JSON.stringify({ ids }),
		});
		expect(response.status).toBe(400);
	}
});

it.each(["missing", "unreadable"])(
	"skips a %s portrait and still exports both contacts and the other photo",
	async (problem) => {
		const { ctx } = runtime;
		const ids: string[] = [];
		for (const shade of [40, 90]) {
			const { id } = await savePerson(
				ctx,
				null,
				{ edit: person({ latin: `Name ${shade}` }), baseUpdatedAt: null },
				"owner",
			);
			const photoId = await insertPhoto(ctx, { personId: id, shade });
			await insertFace(ctx, embedding({ 0: 1 }), { personId: id, photoId });
			const { avatarSha } = await getPerson(ctx.db, id);
			if (!avatarSha) throw new Error("Expected avatar");
			if (!ids.length) {
				await ctx.blobs.delete(avatarSha);
				if (problem === "unreadable")
					await ctx.blobs.put(avatarSha, Buffer.from("corrupt"), "image/jpeg");
			}
			ids.push(id);
		}
		const response = await client.request(`/api/export/contacts.vcf?photos=1&ids=${ids.join(",")}`);
		expect(response.status).toBe(200);
		const cards = parseVCards(await response.text());
		expect(cards.map((c) => [c.formattedName, c.photos.length])).toEqual([
			["Name 40", 0],
			["Name 90", 1],
		]);
	},
);

const settings = "/api/settings/calendar-feed";
it("limits even feed status to the owner and never reveals a previous URL", async () => {
	for (const scope of ["read", "write"] as const) {
		const headers = await bearer(scope);
		for (const method of ["GET", "POST", "DELETE"]) {
			expect((await client.anonymous(settings, { method })).status).toBe(401);
			expect((await client.anonymous(settings, { method, headers })).status).toBe(403);
		}
	}
	expect(await (await client.request(settings)).json()).toEqual({ enabled: false });
});

it("allows cookie-free polls and invalidates old links on both replacement and revocation", async () => {
	const saved = await savePerson(
		runtime.ctx,
		null,
		{ edit: ouyang(), baseUpdatedAt: null },
		"owner",
	);
	const create = async () => {
		const response = await client.request(settings, { method: "POST" });
		expect(response.status).toBe(201);
		expect(response.headers.get("cache-control")).toBe("no-store");
		const { url } = calendarFeedCreatedSchema.parse(await response.json());
		expect(url).toMatch(/^https:\/\/cards\.example\/api\/calendar\/[\w-]{43}\.ics$/);
		return url;
	};
	const first = await create();
	expect(await (await client.request(settings)).json()).toEqual({ enabled: true });
	const feed = await client.anonymous(first);
	expect(feed.status).toBe(200);
	expect(feed.headers.get("content-type")).toBe("text/calendar; charset=utf-8");
	expect(feed.headers.get("cache-control")).toBe("no-store");
	const text = await feed.text();
	expect(text).toContain(`URL:https://cards.example/people/${saved.id}`);
	expect(text).toContain(PRIVATE.followupNote);
	expect((await client.anonymous(`/api/calendar/${"a".repeat(43)}.ics`)).status).toBe(404);
	const next = await create();
	expect((await client.anonymous(first)).status).toBe(404);
	expect((await client.anonymous(next)).status).toBe(200);
	expect((await client.request(settings, { method: "DELETE" })).status).toBe(204);
	expect(await (await client.request(settings)).json()).toEqual({ enabled: false });
	expect((await client.anonymous(next)).status).toBe(404);
});

it("uses the request origin including its port for a local installation without a public URL", async () => {
	runtime.ctx.config.publicUrl = null;
	const origin = "http://192.168.1.5:8765";
	const response = await client.request(`${origin}${settings}`, {
		method: "POST",
		headers: { Origin: origin },
	});
	expect(response.status).toBe(201);
	const { url } = calendarFeedCreatedSchema.parse(await response.json());
	expect(new URL(url).origin).toBe(origin);
	expect((await client.anonymous(url)).status).toBe(200);
});

it.each([
	["127.0.0.1", "https:"],
	["192.0.2.1", "http:"],
])(
	"checks the peer %s before using forwarded HTTPS in feed links",
	async (remoteAddress, protocol) => {
		runtime.ctx.config.publicUrl = null;
		const response = await client.app.request(
			`http://localhost:8765${settings}`,
			{
				method: "POST",
				headers: {
					Cookie: client.cookie,
					Origin: "https://localhost:8765",
					"X-Forwarded-Proto": "https, http",
				},
			},
			{ incoming: { socket: { remoteAddress, remotePort: 50000, remoteFamily: "IPv4" } } },
		);
		expect(response.status).toBe(201);
		const { url } = calendarFeedCreatedSchema.parse(await response.json());
		expect(new URL(url).origin).toBe(`${protocol}//localhost:8765`);
	},
);

it("answers malformed and unknown feed tokens just like an unknown API route", async () => {
	const unknown = await client.request("/api/does-not-exist");
	expect(unknown.status).toBe(404);
	const body = await unknown.text();
	for (const length of [20, 43]) {
		const feed = await client.anonymous(`/api/calendar/${"a".repeat(length)}.ics`);
		expect(feed.status).toBe(404);
		expect(await feed.text()).toEqual(body);
	}
});

it("redacts the feed secret from internal failure logs", async () => {
	const created = await client.request(settings, { method: "POST" });
	const { url } = calendarFeedCreatedSchema.parse(await created.json());
	const messages: string[] = [];
	runtime.ctx.log = createLogger("error", (line) => messages.push(line));
	runtime.ctx.config.timeZone = "Invalid/Zone";
	expect((await client.anonymous(url)).status).toBe(500);
	expect(messages).toHaveLength(1);
	expect(messages.join("")).toContain("/api/calendar/[redacted]");
	expect(messages.join("")).not.toContain(new URL(url).pathname.slice("/api/calendar/".length, -4));
});

for (const method of ["GET", "POST"]) {
	it.each(["contacts.json", "contacts.csv", "google.csv", "contacts.vcf"])(
		`${method} %s keeps its body and distinct omissions after deletion`,
		async (file) => {
			const { ctx } = runtime;
			const edit = personWithTags("Ana", 1);
			edit.contacts = [contact("email", "ana@example.org")];
			const saved = await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
			const ids = [newId(), saved.id, saved.id, "invalid", "invalid"];
			const path = `/api/export/${file}`;
			const read = async (r: TestRuntime) => {
				const app = await signedInApp(r);
				const response =
					method === "GET"
						? await app.request(`${path}?ids=${ids.join(",")}`)
						: await app.request(path, { method, body: JSON.stringify({ ids }) });
				expect(response.status).toBe(200);
				expect(response.headers.get("X-Export-Left-Out")).toBe("2");
				return Buffer.from(await response.arrayBuffer()).toString();
			};
			const expected = await read(runtime);
			expect(expected).toContain("ana@example.org");
			expect(expected).toContain("Group 1");
			let selects = 0;
			const actual = await duringRead(
				runtime,
				new Hold((node) => readsTable("person")(node) && ++selects === 2),
				read,
				() => deletePerson(ctx, saved.id, { deleteCards: false }, "owner"),
			);
			expect(actual).toBe(expected);
		},
	);
}

it("holds a single batch snapshot across the internal 400-ID boundary", async () => {
	const { ctx } = runtime;
	const first = await savePerson(
		ctx,
		null,
		{ edit: personWithTags("First", 1), baseUpdatedAt: null },
		"owner",
	);
	const last = await savePerson(
		ctx,
		null,
		{ edit: personWithTags("Last", 1), baseUpdatedAt: null },
		"owner",
	);
	const ids = [first.id, ...Array.from({ length: 399 }, () => newId()), last.id];
	let queries = 0;
	const result = await duringRead(
		runtime,
		new Hold((node) => readsTable("person")(node) && ++queries === 3),
		async (reader) => {
			const client = await signedInApp(reader);
			const response = await client.request("/api/export/contacts.json", {
				method: "POST",
				body: JSON.stringify({ ids }),
			});
			expect(response.headers.get("X-Export-Left-Out")).toBe("399");
			return response.json();
		},
		() => deletePerson(ctx, last.id, { deleteCards: false }, "owner"),
	);
	expect(result).toMatchObject({ people: [first, last] });
});

it.each(["contacts.json", "contacts.csv", "contacts.vcf", "google.csv"])(
	"POST %s aborts the socket after a later archive",
	async (file) => {
		const first = await addContact("First");
		const last = await addContact("Last");
		const headers = { ...(await bearer("read")), "Content-Type": "application/json" };
		// Skip two header-count queries and (on Google only) the width pass's three queries.
		let reads = 0;
		const hold = new Hold(
			(node) => readsTable("person")(node) && ++reads === (file === "google.csv" ? 7 : 4),
		);
		await duringRead(
			runtime,
			hold,
			async (reader) => {
				const app = await signedInApp(reader);
				const server = serve({ hostname: "127.0.0.1", port: 0, fetch: app.app.fetch });
				try {
					await once(server, "listening");
					const address = server.address();
					if (!address || typeof address === "string") throw Error("Missing listener");
					const ids = [first.id, ...Array.from({ length: 499 }, () => newId()), last.id];
					const response = await fetch(`http://127.0.0.1:${address.port}/api/export/${file}`, {
						method: "POST",
						headers,
						body: JSON.stringify({ ids }),
					});
					expect(response.status).toBe(200);
					expect(response.headers.get("X-Export-Left-Out")).toBe("499");
					await expect(response.blob()).rejects.toThrow();
				} finally {
					await new Promise<void>((resolve) => server.close(() => resolve()));
				}
			},
			() => archivePerson(runtime.ctx, last.id, "owner"),
		);
	},
);

async function seedDirectory(count: number) {
	const { ctx } = runtime;
	const edit = personWithTags("Record 0", 1);
	edit.contacts = [contact("email", "r0@example.org")];
	edit.identities = [identity({ latin: "Studio" }, [{ latin: "Editor" }])];
	edit.note = "x".repeat(1024);
	const first = await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
	await ctx.db.transaction().execute(async (db) => {
		const p = await db.selectFrom("person").selectAll().executeTakeFirstOrThrow();
		const c = await db.selectFrom("contact_point").selectAll().executeTakeFirstOrThrow();
		const role = await db.selectFrom("identity").selectAll().executeTakeFirstOrThrow();
		const title = await db.selectFrom("identity_title").selectAll().executeTakeFirstOrThrow();
		const t = await db.selectFrom("person_tag").selectAll().executeTakeFirstOrThrow();
		for (const part of chunk(
			Array.from({ length: count - 1 }, (_, i) => i + 1),
			250,
		)) {
			const records = part.map((i) => ({
				id: newId(),
				roleId: newId(),
				name: `Record ${i}`,
				email: `r${i}@example.org`,
			}));
			await db
				.insertInto("person")
				.values(
					records.map(({ id, name }) => ({
						...p,
						id,
						name_latin: name,
						name_key_latin: name.toLowerCase(),
					})),
				)
				.execute();
			await db
				.insertInto("identity")
				.values(records.map(({ id, roleId }) => ({ ...role, person_id: id, id: roleId })))
				.execute();
			await db
				.insertInto("identity_title")
				.values(records.map(({ roleId }) => ({ ...title, identity_id: roleId, id: newId() })))
				.execute();
			await db
				.insertInto("contact_point")
				.values(
					records.map(({ id, email }) => ({
						...c,
						id: newId(),
						person_id: id,
						value: email,
						normalized: email,
					})),
				)
				.execute();
			await db
				.insertInto("person_tag")
				.values(records.map(({ id }) => ({ ...t, person_id: id })))
				.execute();
		}
	});
	return first.id;
}

it("lets a scheduled writer start before Google headers and completes writes throughout large exports", async () => {
	const count = 10000;
	const id = await seedDirectory(count);
	const { ctx } = runtime;
	for (const file of ["contacts.json", "contacts.csv", "contacts.vcf", "google.csv"]) {
		const writes: Promise<unknown>[] = [];
		let reads = 0;
		let started = false;
		const write = () => markContacted(ctx, id, "2026-12-20", "owner");
		const db = ctx.db.withPlugin({
			transformQuery({ node }) {
				// Two identity queries per full batch of 500. Start work on the shared handle
				// and schedule one more writer as an incoming request on the next turn.
				if (readsTable("identity")(node) && ++reads % 2 === 1) {
					writes.push(write());
					if (reads === 1)
						writes.push(
							nextTurn().then(() => {
								started = true;
								return write();
							}),
						);
				}
				return node;
			},
			async transformResult({ result }) {
				return result;
			},
		});
		const app = await signedInApp({ ...runtime, ctx: { ...ctx, db } });
		const response = await app.request(`/api/export/${file}`);
		const beforeHeaders = started;
		expect(response.status).toBe(200);
		expect(response.headers.get("X-Export-Left-Out")).toBeNull();
		const body = response.body?.getReader();
		if (!body) throw Error("No body");
		let addresses = 0;
		for (;;) {
			const part = await body.read();
			if (part.done) break;
			addresses += Buffer.from(part.value).toString().split("@example.org").length - 1;
			await nextTurn();
		}
		await Promise.all(writes);
		expect(writes).toHaveLength(file === "google.csv" ? 41 : 21);
		expect(addresses).toBe(count * (file === "contacts.json" ? 2 : 1));
		if (file === "google.csv") expect(beforeHeaders).toBe(true);
	}
}, 180000);

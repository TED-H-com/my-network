import { afterEach, beforeEach, expect, it } from "vitest";
import { signedInApp, type TestClient } from "../../../../test/helpers/http.ts";
import { contact, ouyang, PRIVATE, wangDaming } from "../../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../../test/helpers/runtime.ts";
import { calendarFeedCreatedSchema } from "../../../shared/api.ts";
import { createApiToken } from "../../auth/tokens.ts";
import { savePerson } from "../../domain/people.ts";
import { parseJsonExport } from "../../export/json.ts";
import { parseVCards } from "../../export/vcard.ts";
import { parseImportFile } from "../../import/index.ts";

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
		const bytes = Buffer.from(await response.arrayBuffer());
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

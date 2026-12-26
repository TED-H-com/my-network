import { PDFDocument } from "pdf-lib";
import sharp from "sharp";
import { afterEach, beforeEach, expect, it } from "vitest";
import { signedInApp, type TestClient } from "../../../../test/helpers/http.ts";
import { renderTestCard } from "../../../../test/helpers/images.ts";
import { contact, identity, person } from "../../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../../test/helpers/runtime.ts";
import { selfCardsSchema } from "../../../shared/api.ts";
import { createApiToken } from "../../auth/tokens.ts";
import { createCard } from "../../domain/cards.ts";
import { savePerson } from "../../domain/people.ts";
import { writeSetting } from "../../domain/settings.ts";
import { decodeCodes } from "../../qr/decode.ts";

let runtime: TestRuntime;
let client: TestClient;
let headers: Headers;
beforeEach(async () => {
	runtime = await createTestRuntime(
		{ MYNETWORK_TIME_ZONE: "America/New_York" },
		{ now: () => new Date("2027-01-01T01:00:00Z") },
	);
	client = await signedInApp(runtime);
	const { ctx } = runtime;
	const { token } = await createApiToken(ctx.db, ctx.now().toISOString(), {
		name: "printer",
		scope: "read",
	});
	headers = new Headers({ Authorization: `Bearer ${token}` });
});
afterEach(async () => runtime.dispose());
const read = (path: string) => client.anonymous(path, { headers });

it("prints eight fronts per A4 page and includes a back page only for duplex sheets", async () => {
	const card = await createCard(runtime.ctx, {
		front: await renderTestCard(),
		back: await renderTestCard({ lines: ["Back"] }),
	});
	const path = `/api/print/scan-sheet.pdf?cards=${card.id}&copies=9`;
	expect((await client.anonymous(path)).status).toBe(401);
	for (const [params, pages] of [
		["", 2],
		["&backs=duplex", 4],
		["&backs=beside&cropMarks=0", 3],
	] as const) {
		const response = await read(path + params);
		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toBe("application/pdf");
		expect(response.headers.get("cache-control")).toBe("no-store");
		expect(response.headers.get("content-disposition")).toBe(
			'attachment; filename="my-network-20261231.pdf"',
		);
		const pdf = await PDFDocument.load(await response.arrayBuffer());
		expect(pdf.getPageCount()).toBe(pages);
		expect(pdf.getPage(0).getWidth()).toBeCloseTo((210 * 72) / 25.4);
	}
});

it("rejects an invalid sheet or unknown card", async () => {
	const sheet = "/api/print/scan-sheet.pdf?cards=";
	for (const input of [
		"",
		"abc&copies=21",
		"abc&copies=0",
		"abc&size=80x80",
		"abc&paper=A5",
		Array(201).fill("x").join(","),
	]) {
		expect((await read(sheet + input)).status).toBe(400);
	}
	expect((await read(`${sheet}unknown`)).status).toBe(404);
});

async function saveSelf() {
	const edit = person(
		{ local: "李文", latin: "Wen Li" },
		{
			isSelf: true,
			identities: [
				identity(
					{ local: "科技", latin: "Tech" },
					[
						{ local: "經理", latin: "Manager" },
						{ local: "顧問", latin: "Consultant" },
					],
					{
						isPrimary: true,
						contacts: [contact("email", "wen@example.com")],
					},
				),
				identity({ local: "書店", latin: "Books" }, [{ local: "店長", latin: "Owner" }]),
			],
		},
	);
	return savePerson(runtime.ctx, null, { edit, baseUpdatedAt: null }, "owner");
}

it("links each self role to working read-scoped SVG, PNG and matching public vCard", async () => {
	const path = "/api/self/cards";
	expect((await client.anonymous(path)).status).toBe(401);
	expect(await (await read(path)).json()).toEqual({ person: null });
	const stored = await saveSelf();
	const { person } = selfCardsSchema.parse(await (await read(path)).json());
	expect(person?.id).toBe(stored.id);
	expect(person?.roles.map((role) => role.identityId)).toEqual(
		stored.identities.map((role) => role.id),
	);
	for (const role of person?.roles ?? []) {
		expect((await client.anonymous(role.svgUrl)).status).toBe(401);
		expect((await client.anonymous(role.pngUrl)).status).toBe(401);
		const svg = await read(role.svgUrl);
		expect(svg.headers.get("content-type")).toBe("image/svg+xml");
		expect(svg.headers.get("cache-control")).toBe("no-store");
		expect(svg.headers.get("x-card-overflow")).toBe("%5B%5D");
		expect(await svg.text()).toContain(role.organization.local);
		const png = await read(`${role.pngUrl}?dpi=600`);
		expect(png.headers.get("content-type")).toBe("image/png");
		const vcf = await (await read(role.vCardUrl)).text();
		expect(vcf).toContain(role.organization.latin);
		expect(await decodeCodes(new Uint8Array(await png.arrayBuffer()))).toEqual([
			{ format: "QRCode", text: vcf },
		]);
	}
});

it("applies script, colour, size, language and dpi, and reports missing lines in both formats", async () => {
	const { ctx } = runtime;
	const saved = await saveSelf();
	const base = `/api/people/${saved.id}/identities/${saved.identities[0]?.id}/card`;
	await writeSetting(ctx.db, ctx.now().toISOString(), "preferences", {
		language: "en",
		defaultRegion: "TW",
	});
	const query = "?script=latin&template=minimal&accent=%23aa77bb&size=88.9x50.8";
	const svg = await read(`${base}.svg${query}`);
	const text = await svg.text();
	expect(text).toContain("Email wen@example.com");
	expect(text).toContain("#aa77bb");
	expect(text).toContain('width="88.9mm"');
	expect(text).not.toContain("李文");
	const png = await read(`${base}.png${query}&dpi=200`);
	expect(await sharp(Buffer.from(await png.arrayBuffer())).metadata()).toMatchObject({
		density: 200,
		width: 700,
		height: 400,
	});
	for (const response of [svg, png]) {
		expect(JSON.parse(decodeURIComponent(response.headers.get("x-card-overflow") ?? ""))).toEqual([
			"Consultant",
		]);
	}
	const local = await read(`${base}.svg?template=minimal&script=local`);
	expect(decodeURIComponent(local.headers.get("x-card-overflow") ?? "")).toBe('["顧問"]');
});

it("rejects unknown roles, invalid resolutions, colours and templates", async () => {
	const saved = await saveSelf();
	const base = `/api/people/${saved.id}/identities`;
	expect((await read(`${base}/missing/card.svg`)).status).toBe(404);
	for (const bad of [
		"png?dpi=71",
		"png?dpi=1201",
		"svg?photo=yes",
		"svg?accent=red",
		"svg?template=plain",
	]) {
		expect((await read(`${base}/${saved.identities[0]?.id}/card.${bad}`)).status).toBe(400);
	}
});

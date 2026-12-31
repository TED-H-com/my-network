import {
	decodePDFRawStream,
	PDFArray,
	PDFDocument,
	PDFName,
	PDFNumber,
	PDFRawStream,
} from "pdf-lib";
import sharp from "sharp";
import { afterEach, beforeEach, expect, it } from "vitest";
import { signedInApp, type TestClient } from "../../../../test/helpers/http.ts";
import { renderTestCard } from "../../../../test/helpers/images.ts";
import { contact, identity, person } from "../../../../test/helpers/people.ts";
import {
	createTestRuntime,
	duringRead,
	type TestRuntime,
} from "../../../../test/helpers/runtime.ts";
import { Hold, readsTable } from "../../../../test/helpers/staging.ts";
import { selfCardsSchema } from "../../../shared/api.ts";
import { createApiToken } from "../../auth/tokens.ts";
import { createCard } from "../../domain/cards.ts";
import { deletePerson } from "../../domain/lifecycle.ts";
import { savePerson } from "../../domain/people.ts";
import { writeSetting } from "../../domain/settings.ts";
import { parseVCards } from "../../export/vcard.ts";
import { decodeCodes } from "../../qr/decode.ts";
import { CARD_SVG_POLICY } from "./print.ts";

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

it.each(["profile", "SVG"])(
	"keeps role data in the %s when deleted during printing",
	async (kind) => {
		const saved = await saveSelf();
		const path =
			kind === "profile"
				? "/api/self/cards"
				: `/api/people/${saved.id}/identities/${saved.identities[0]?.id}/card.svg`;
		const expected = await (await read(path)).text();
		expect(expected).toContain("科技");
		const result = await duringRead(
			runtime,
			new Hold(readsTable("identity")),
			async (reader) => {
				const app = await signedInApp(reader);
				return (await app.anonymous(path, { headers })).text();
			},
			() => deletePerson(runtime.ctx, saved.id, { deleteCards: false }, "owner"),
		);
		expect(result).toBe(expected);
	},
);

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
		expect(svg.headers.get("x-card-qr")).toBe("full");
		expect(svg.headers.get("content-type")).toBe("image/svg+xml");
		expect(svg.headers.get("cache-control")).toBe("no-store");
		expect(svg.headers.get("x-card-overflow")).toBe("%5B%5D");
		expect(await svg.text()).toContain(role.organization.local);
		const png = await read(`${role.pngUrl}?dpi=600`);
		expect(png.headers.get("x-card-qr")).toBe("full");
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
		showLocalNumbers: true,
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

async function rolePath(edit: ReturnType<typeof person>) {
	const saved = await savePerson(runtime.ctx, null, { edit, baseUpdatedAt: null }, "owner");
	return `/api/people/${saved.id}/identities/${saved.identities[0]?.id}/`;
}

async function cardPath(edit: ReturnType<typeof person>) {
	return `${await rolePath(edit)}card`;
}

function detailedRole() {
	return identity(
		{
			local: "台灣範例國際智慧資訊科技股份有限公司",
			latin: "Example International Intelligent Information Technology Corporation",
		},
		[
			{ local: "技術開發部總經理", latin: "General Manager of Technology Development" },
			{ local: "執行董事", latin: "Executive Director" },
		],
		{
			department: {
				local: "亞太區研發暨合作事業部",
				latin: "Asia Pacific Research and Partnerships Division",
			},
			contacts: [
				contact("phone", "02-2345-6789 分機 123"),
				contact("fax", "02-2345-6780"),
				contact("mobile", "0912-345-678"),
				contact("email", "david.wang@example.com"),
				contact("website", "https://example.com/contact/technology-development/david-wang"),
				contact("address", "台灣台北市信義區信義路五段七號八十九樓亞太區研發暨合作事業部", {
					valueLatin:
						"Asia Pacific Research and Partnerships Division, 89F, No. 7, Section 5, Xinyi Road, Xinyi District, Taipei City, Taiwan",
				}),
				contact("line", "david-wang"),
			],
		},
	);
}

const name = { local: "王大明", latin: "David Wang" };
async function decoded(path: string, query: string) {
	const svg = await read(`${path}.svg?${query}`);
	expect(svg.status).toBe(200);
	const png = await read(`${path}.png?dpi=600&${query}`);
	expect(png.status).toBe(200);
	const qr = svg.headers.get("x-card-qr");
	expect(png.headers.get("x-card-qr")).toBe(qr);
	const codes = await decodeCodes(new Uint8Array(await png.arrayBuffer()));
	expect(codes).toHaveLength(1);
	const cards = parseVCards(codes[0]?.text ?? "");
	expect(cards).toMatchObject([{ version: "3.0" }]);
	return {
		qr,
		card: cards[0],
		svg: await svg.text(),
		overflow: decodeURIComponent(svg.headers.get("x-card-overflow") ?? ""),
	};
}

it.each(["90x54", "91x55", "88.9x50.8", "85x55", "85.6x54"])(
	"keeps the detailed role printable with a decodable QR at %s",
	async (size) => {
		const path = await cardPath(person(name, { identities: [detailedRole()] }));
		const { qr, card, svg, overflow } = await decoded(path, `size=${size}`);
		expect(qr).toBe("reduced:social,fax,website,address");
		expect(card).toMatchObject({
			formattedName: "王大明 David Wang",
			urls: [],
			addresses: [],
			phones: [{ value: "+886223456789" }, { value: "+886912345678" }],
			emails: [{ value: "david.wang@example.com" }],
		});
		expect(card?.orgs[0]?.department).toContain("亞太區");
		for (const text of ["david-wang", "02-2345-6780", "https://example.com", "信義路"])
			expect(svg + overflow).toContain(text);
	},
);

it("retains websites when only social links have to be omitted", async () => {
	const role = identity({ latin: "Example" }, [], {
		contacts: [contact("website", "https://example.com"), contact("other", "x".repeat(1200))],
	});
	const { qr, card } = await decoded(
		await cardPath(person(name, { identities: [role] })),
		"template=modern",
	);
	expect(qr).toBe("reduced:social");
	expect(card?.urls).toMatchObject([{ value: "https://example.com" }]);
});

it.each(["both", "latin"])(
	"retains the first printed script for %s when the department is too long",
	async (script) => {
		const role = identity(
			{ local: "範例", latin: "Example" },
			[{ local: "董事", latin: "Director" }],
			{ department: { local: "研".repeat(400), latin: "Research" } },
		);
		const { qr, card } = await decoded(
			await cardPath(person(name, { identities: [role] })),
			`script=${script}`,
		);
		expect(qr).toBe("reduced:department,second-script");
		expect(card).toMatchObject({
			formattedName: script === "latin" ? name.latin : name.local,
			orgs: [{ name: script === "latin" ? "Example" : "範例", department: "" }],
			titles: [{ value: script === "latin" ? "Director" : "董事" }],
		});
	},
);

it("retains only the first telephone and email when even a single script is too long", async () => {
	const role = detailedRole();
	for (let i = 0; i < 30; i++) role.contacts.push(contact("email", `address${i}@example.com`));
	const { qr, card } = await decoded(
		await cardPath(person(name, { identities: [role] })),
		"script=local",
	);
	expect(qr).toBe("reduced:social,fax,website,address,department,second-script,other-contacts");
	expect(card).toMatchObject({
		formattedName: name.local,
		phones: [{ value: "+886223456789" }],
		emails: [{ value: "david.wang@example.com" }],
		titles: [{ value: "技術開發部總經理 / 執行董事" }],
	});
});

it("omits the QR alone if even the essential fields exceed capacity", async () => {
	const role = identity({ local: "大".repeat(400) }, [{ latin: "Chair" }]);
	const path = await cardPath(person(name, { identities: [role] }));
	const svg = await read(`${path}.svg`);
	expect(svg.status).toBe(200);
	expect(svg.headers.get("x-card-qr")).toBe("none");
	const text = await svg.text();
	expect(text).toContain(name.latin);
	expect(text).not.toContain("<path");
});

it.each([
	["A4", "90x54", "1", 1, 1],
	["A4", "90x54", "8", 8, 1],
	["A4", "90x54", "9", 9, 2],
	["A4", "88.9x50.8", "", 10, 1],
	["Letter", "91x55", "100", 100, 13],
] as const)(
	"prints true-size cards on %s at %s for count %s",
	async (paper, size, count, copies, pages) => {
		const path = await cardPath(person(name, { identities: [detailedRole()] }));
		const params = new URLSearchParams({ paper, size });
		if (count) params.set("count", count);
		if (paper === "Letter") params.set("cropMarks", "0");
		const response = await read(`${path}-sheet.pdf?${params}`);
		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toBe("application/pdf");
		expect(response.headers.get("content-disposition")).toBe(
			'attachment; filename="my-network-20261231.pdf"',
		);
		expect(response.headers.get("x-card-qr")).toBe(
			(await read(`${path}.svg?${params}`)).headers.get("x-card-qr"),
		);
		const pdf = await PDFDocument.load(await response.arrayBuffer());
		expect(pdf.getPageCount()).toBe(pages);
		const pt = 72 / 25.4;
		const widths = pdf.getPages().flatMap((page) => {
			expect(page.getWidth()).toBeCloseTo((paper === "A4" ? 210 : 215.9) * pt);
			expect(page.getHeight()).toBeCloseTo((paper === "A4" ? 297 : 279.4) * pt);
			const streams = page.node.Contents();
			if (!(streams instanceof PDFArray)) throw new Error("Missing page contents");
			return streams.asArray().flatMap((_, i) => {
				const text = Buffer.from(
					decodePDFRawStream(streams.lookup(i, PDFRawStream)).decode(),
				).toString("ascii");
				expect(text.includes("0.25 w")).toBe(paper === "A4");
				return [...text.matchAll(/^([\d.]+) 0 0 [\d. ]+ cm\n\/\S+ Do$/gm)].map((m) => Number(m[1]));
			});
		});
		expect(widths).toHaveLength(copies);
		const mm = Number(size.split("x")[0]);
		for (const width of widths) expect(Math.abs(width - mm * pt)).toBeLessThan(0.5);
		const images = pdf.context
			.enumerateIndirectObjects()
			.flatMap(([, obj]) =>
				obj instanceof PDFRawStream && obj.dict.get(PDFName.of("Subtype")) === PDFName.of("Image")
					? [obj]
					: [],
			);
		expect(images).toHaveLength(1);
		const image = images[0];
		if (!image) throw new Error("Missing card image");
		const pixels = image.dict.lookup(PDFName.of("Width"), PDFNumber).asNumber();
		expect(Math.abs(pixels - (mm * 600) / 25.4)).toBeLessThan(2);
		if (copies === 1) {
			const [code] = await decodeCodes(image.contents);
			expect(parseVCards(code?.text ?? "")).toMatchObject([{ formattedName: "王大明 David Wang" }]);
		}
	},
);

it("offers self sheets to readers and checks the person, role and sheet options", async () => {
	const self = await saveSelf();
	const path = `/api/people/${self.id}/identities/${self.identities[0]?.id}/card-sheet.pdf`;
	expect((await client.anonymous(path)).status).toBe(401);
	expect((await read(`${path}?cropMarks=0`)).status).toBe(200);
	const other = await savePerson(
		runtime.ctx,
		null,
		{ edit: person(name), baseUpdatedAt: null },
		"owner",
	);
	expect((await read(path.replace(self.id, other.id))).status).toBe(404);
	for (const bad of ["count=0", "count=101", "count=1.5", "paper=A3", "cropMarks=yes", "script=x"])
		expect((await read(`${path}?${bad}`)).status).toBe(400);
});

it.each(["full", "reduced:department,second-script"])(
	"decodes both standalone images to the same public role as the %s card",
	async (expected) => {
		const role = identity({ local: "試驗所", latin: "Test Lab" }, [], {
			note: "private-role",
			contacts: [
				contact("email", "work@example.test"),
				contact("email", "private-retired@example.test", { status: "retired" }),
			],
			department: { local: expected === "full" ? "" : "研".repeat(400), latin: "" },
		});
		const edit = person(
			{ local: "測試員", latin: "Test Pilot" },
			{
				note: "private-person",
				nickname: "private-alias",
				contacts: [contact("email", "private-personal@example.test")],
				identities: [role, identity({ latin: "private-other" }, [])],
			},
		);
		const base = await rolePath(edit);
		const query = "?size=88.9x50.8&script=latin";
		const card = await read(`${base}card.png${query}&dpi=600`);
		const codes = await decodeCodes(new Uint8Array(await card.arrayBuffer()));
		const vcf = await (await read(`${base}contact.vcf`)).text();
		expect(vcf).not.toContain("private");
		expect(card.headers.get("X-Card-Qr")).toBe(expected);
		expect(codes).toHaveLength(1);
		expect(codes[0]?.text).toContain("work@example.test");
		expect(codes[0]?.text).not.toContain("private");
		if (expected === "full") expect(codes[0]?.text).toBe(vcf);
		else {
			expect(vcf).toContain("研");
			expect(codes[0]?.text).toContain("Test Pilot");
			expect(codes[0]?.text).not.toContain("測試員");
		}
		for (const format of ["svg", "png"]) {
			const image = await read(`${base}qr.${format}${query}&audience=owner`);
			expect(image.status).toBe(200);
			expect(image.headers.get("X-Card-Qr")).toBe(card.headers.get("X-Card-Qr"));
			expect(image.headers.get("Cache-Control")).toBe("no-store");
			expect(image.headers.get("Content-Type")).toBe(
				format === "svg" ? "image/svg+xml" : "image/png",
			);
			if (format === "svg")
				expect(image.headers.get("Content-Security-Policy")).toBe(CARD_SVG_POLICY);
			const bytes = new Uint8Array(await image.arrayBuffer());
			expect(await decodeCodes(bytes)).toEqual(codes);
			if (format === "svg")
				expect(Buffer.from(bytes).toString()).not.toMatch(/<text|<image|private/);
		}
	},
);

it("keeps four white modules and crisp whole pixels at the default and both QR size limits", async () => {
	const base = await rolePath(person(name, { identities: [identity({ latin: "Test Lab" }, [])] }));
	for (const px of ["239", "2049", "bad", "241.5"])
		expect((await read(`${base}qr.png?px=${px}`)).status).toBe(400);
	for (const px of [undefined, 240, 2048]) {
		const image = await read(`${base}qr.png${px ? `?px=${px}` : ""}`);
		expect(image.status).toBe(200);
		const bytes = Buffer.from(await image.arrayBuffer());
		const { data, info } = await sharp(bytes)
			.removeAlpha()
			.raw()
			.toBuffer({ resolveWithObject: true });
		expect(info.height).toBe(info.width);
		expect(new Set(data)).toEqual(new Set([0, 255]));
		// The first black run is the seven-module top edge of the upper left finder.
		const start = data.indexOf(0) / info.channels;
		const pitch = (data.indexOf(255, start * info.channels) / info.channels - start) / 7;
		expect(Number.isInteger(pitch)).toBe(true);
		expect(start).toBe(4 * pitch * (info.width + 1));
		const modules = info.width / pitch;
		expect(Number.isInteger(modules)).toBe(true);
		expect(Math.floor((px ?? 1024) / modules)).toBe(pitch);
		expect(await decodeCodes(bytes)).toHaveLength(1);
	}
});

it("protects both QR routes like the card and reports unavailable QR codes", async () => {
	const base = await rolePath(
		person(name, { identities: [identity({ local: "大".repeat(400) }, [])] }),
	);
	expect((await read(`${base}card.svg`)).headers.get("X-Card-Qr")).toBe("none");
	for (const format of ["svg", "png"]) {
		const path = `${base}qr.${format}`;
		expect((await client.anonymous(path)).status).toBe(401);
		for (const site of ["same-site", "cross-site"])
			expect((await client.request(path, { headers: { "Sec-Fetch-Site": site } })).status).toBe(
				403,
			);
		const result = await read(path);
		expect(result.status).toBe(409);
		expect(result.headers.get("X-Card-Qr")).toBe("none");
		expect(result.headers.get("Cache-Control")).toBe("no-store");
		expect(await result.json()).toMatchObject({
			error: { code: "conflict", details: { reason: "qr_unavailable" } },
		});
	}
});

import { createWriteStream } from "node:fs";
import { join } from "node:path";
import {
	restoreInstallationBackup,
	writeInstallationBackup,
} from "../../src/server/domain/backup.ts";
import { createCard } from "../../src/server/domain/cards.ts";
import { exportContacts } from "../../src/server/domain/exports.ts";
import { applyImport, previewImport } from "../../src/server/domain/import.ts";
import { savePerson } from "../../src/server/domain/people.ts";
import { openReviewItem } from "../../src/server/domain/review.ts";
import {
	exportQuerySchema,
	googleCsvQuerySchema,
	vCardExportQuerySchema,
} from "../../src/shared/api.ts";
import { AppError } from "../../src/shared/errors.ts";
import type { PersonDetail } from "../../src/shared/model.ts";
import { reviewSubject } from "../../src/shared/review.ts";
import { signedInApp } from "../../test/helpers/http.ts";
import { renderTestCard } from "../../test/helpers/images.ts";
import { contact, identity, person } from "../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../test/helpers/runtime.ts";
import type { Bench } from "./harness.ts";

const seed = 731;
function record(index: number) {
	const id = index + 1;
	const key = (Math.imul(id, 2654435761) + seed) >>> 0;
	const surname = "林陳李王周楊葉鄭"[index % 8];
	const given = ["Mivo", "Nelo", "Zavi", "Runi", "Kivo"][index % 5];
	return {
		name: { local: `${surname}星羽${id}`, latin: `${given} Quill${id}` },
		address: `星河市雲朵區晨光路${id}號`,
		email: `quill${id}@example.test`,
		org: key % 97,
		roles: 1 + (key % 3),
	};
}

async function save(runtime: TestRuntime, index: number) {
	const { name, address, email, org, roles } = record(index);
	const edit = person(name, {
		identities: Array.from({ length: roles }, (_, i) => {
			const company = (org + i) % 97;
			return identity(
				{ local: `星雲工坊${company}`, latin: `Nebula Studio ${company}` },
				[i === 0 ? { local: "設計師", latin: "Designer" } : { local: "顧問", latin: "Advisor" }],
				{
					isPrimary: i === 0,
					contacts: [
						contact("email", i === 0 ? email : `role${i}.${email}`),
						contact("address", address),
					],
				},
			);
		}),
		tags: [
			{ name: index % 4 === 0 ? "夥伴" : "客戶", category: "relationship", source: "user" },
			{ name: `產業${org % 7}`, category: "industry", source: "user" },
			{ name: `地區${index % 3}`, category: "region", source: "user" },
		],
		nextFollowupDate: index % 7 === 0 ? "2020-01-01" : null,
	});
	const { ctx } = runtime;
	const saved = await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
	// Include open questions so /review also has to resolve person summaries.
	if (index % 10 === 0) {
		await openReviewItem(ctx.db, ctx.now().toISOString(), {
			kind: "tag_suggestion",
			subjectKey: reviewSubject.tagSuggestion(saved.id),
			personId: saved.id,
			payload: { tags: [{ name: "設計", category: "industry" }] },
		});
	}
	return saved;
}

export async function seedPeople(runtime: TestRuntime, count: number) {
	const first = await save(runtime, 0);
	for (let i = 1; i < count; i++) await save(runtime, i);
	return first;
}

export async function api(bench: Bench, runtime: TestRuntime, first: PersonDetail) {
	const client = await signedInApp(runtime);
	const tag = first.tags.find((t) => t.name === "夥伴");
	if (!tag) throw new AppError("internal", "Missing seeded tag");
	for (const [name, path] of [
		["/api/people", "/api/people"],
		["/api/people?q=林", "/api/people?q=林"],
		["/api/people?q=Mivo", "/api/people?q=Mivo"],
		["/api/people?tagIds=:id (夥伴)", `/api/people?tagIds=${tag.id}`],
		["/api/people?followup=due", "/api/people?followup=due"],
		["/api/people/:id", `/api/people/${first.id}`],
		["/api/dashboard", "/api/dashboard"],
		["/api/organizations", "/api/organizations"],
		["/api/review", "/api/review"],
	] as const) {
		const body = await bench.time(`GET ${name}`, async () => {
			const response = await client.request(path);
			if (response.status !== 200)
				throw new AppError("internal", `GET ${name} returned ${response.status}`);
			return response.arrayBuffer();
		});
		if (
			(path.startsWith("/api/people?") ||
				path === "/api/people" ||
				path === "/api/review" ||
				path === "/api/organizations") &&
			!JSON.parse(Buffer.from(body).toString()).items.length
		) {
			throw new AppError("internal", `No matches for ${name}`);
		}
	}
}

export async function exportsFor(bench: Bench, { ctx }: TestRuntime) {
	const formats: [string, Parameters<typeof exportContacts>[1]][] = [
		["vCard 3.0", { format: "vcf", query: vCardExportQuerySchema.parse({ version: "3.0" }) }],
		["vCard 4.0", { format: "vcf", query: vCardExportQuerySchema.parse({ version: "4.0" }) }],
		["CSV", { format: "csv", query: exportQuerySchema.parse({}) }],
		["Google CSV", { format: "google", query: googleCsvQuerySchema.parse({}) }],
		["JSON", { format: "json", query: exportQuerySchema.parse({}) }],
	];
	for (const [name, request] of formats) {
		await bench.time(
			name,
			async () => {
				let size = 0;
				for await (const chunk of exportContacts(ctx, request)) size += Buffer.byteLength(chunk);
				return size;
			},
			{ bytes: (size) => size },
		);
	}
}

// Migrations and disposal are outside the clock. No sample inherits an earlier write.
async function onEmpty<T>(bench: Bench, name: string, fn: (runtime: TestRuntime) => Promise<T>) {
	let runtime: TestRuntime;
	return bench.time(name, () => fn(runtime), {
		before: async () => {
			runtime = await createTestRuntime();
		},
		after: () => runtime.dispose(),
	});
}

function files(count: number) {
	const cards: string[] = [];
	const csv = [
		"First Name,Organization Name,Organization Title,E-mail 1 - Value,Address 1 - Formatted",
	];
	for (let i = 0; i < count; i++) {
		const { name, address, email, org } = record(i);
		const full = `${name.latin} ${name.local}`;
		const company = `星雲工坊${org} Nebula Studio ${org}`;
		const title = "設計師 Designer";
		cards.push(
			"BEGIN:VCARD",
			"VERSION:3.0",
			`N:${name.local};;;;`,
			`FN:${full}`,
			`ORG:${company}`,
			`TITLE:${title}`,
			`EMAIL:${email}`,
			`ADR;TYPE=WORK:;;${address};;;;`,
			"END:VCARD",
		);
		csv.push([full, company, title, email, address].join(","));
	}
	return {
		vcard: Buffer.from(`${cards.join("\r\n")}\r\n`),
		google: Buffer.from(`${csv.join("\r\n")}\r\n`),
	};
}

export async function imports(bench: Bench, count: number) {
	const { vcard, google } = files(count);
	const runtime = await createTestRuntime();
	try {
		const preview = await bench.time("vCard 3.0 preview", () => previewImport(runtime.ctx, vcard));
		const csv = await bench.time("Google CSV preview", () => previewImport(runtime.ctx, google));
		if (
			preview.format !== "vcard" ||
			csv.format !== "google-csv" ||
			preview.contacts.length !== count ||
			csv.contacts.length !== count
		) {
			throw new AppError("internal", "Unexpected import format or contact count");
		}
		const choices = {
			encoding: preview.encoding,
			fileSha256: preview.fileSha256,
			decisions: preview.contacts.map(({ position }) => ({ position, action: "new" as const })),
		};
		await onEmpty(bench, "vCard 3.0 apply", async ({ ctx }) => {
			const report = await applyImport(ctx, vcard, choices, "owner");
			if (report.created.length !== count || report.failed.length)
				throw new AppError("internal", report.failed[0]?.message ?? "Incomplete import");
		});
	} finally {
		await runtime.dispose();
	}
}

export async function storeCards({ ctx }: TestRuntime, count: number) {
	const ids: string[] = [];
	for (let i = 0; i < count; i++) {
		const { name, email } = record(i);
		const front = await renderTestCard({ lines: [name.local, name.latin, email] });
		ids.push((await createCard(ctx, { front }, "owner")).id);
	}
	return ids;
}

export async function backup(bench: Bench, runtime: TestRuntime, count: number) {
	const pictures = 50;
	await storeCards(runtime, pictures);
	const path = join(runtime.dataDir, "backup.zip");
	for (const includePhotos of [false, true]) {
		await bench.time(
			includePhotos ? "ZIP with 50 cards" : "ZIP without pictures",
			async () => {
				const output = createWriteStream(path);
				const manifest = await writeInstallationBackup(runtime.ctx, output, { includePhotos });
				// Each uploaded front has an original and a thumbnail.
				if (manifest.blobs.count !== (includePhotos ? 2 * pictures : 0))
					throw new AppError("internal", "Unexpected backup picture count");
				return output.bytesWritten;
			},
			{ bytes: (size) => size },
		);
	}
	await onEmpty(bench, "Restore ZIP with 50 cards", async ({ ctx }) => {
		const report = await restoreInstallationBackup(ctx, path);
		if (
			report.rows.person !== count ||
			report.blobsWritten !== 2 * pictures ||
			report.missingBlobs
		) {
			throw new AppError("internal", "Incomplete backup restore");
		}
	});
}

import { expect, it } from "vitest";
import {
	entityFixture,
	malformed,
	shapeError,
	snapshot,
	stoppedLink,
} from "../../../../test/helpers/entity-ids.ts";
import { createApiToken, revokeApiToken } from "../../auth/tokens.ts";
import { CALIBRATION_JOB } from "../../domain/face-calibration-job.ts";
import { previewImport } from "../../domain/import.ts";
import { parseJsonExport } from "../../export/json.ts";
import { importKind } from "../../google/import.ts";
import { enqueueJob } from "../../jobs/queue.ts";

it("checks active and revoked tokens and browser session hashes", async () => {
	const { db, ctx, refuse } = await entityFixture();
	const at = ctx.now().toISOString();
	const { view } = await createApiToken(db, at, { name: "reader", scope: "read" });
	for (const id of malformed(view.id))
		await refuse(`/tokens/${encodeURIComponent(id)}/revoke`, {}, 404, `API token ${id} not found`);
	await revokeApiToken(db, at, view.id);
	for (const id of malformed(view.id))
		await refuse(
			`/tokens/${encodeURIComponent(id)}`,
			undefined,
			404,
			`API token ${id} not found`,
			"DELETE",
		);
	const { id_hash } = await db.selectFrom("session").select("id_hash").executeTakeFirstOrThrow();
	for (const id of [...malformed(id_hash), "A".repeat(64)])
		await refuse(
			`/sessions/${encodeURIComponent(id)}`,
			undefined,
			404,
			"Session not found",
			"DELETE",
		);
});

it("checks calibration and Google import job IDs", async () => {
	const { ctx, db, refuse } = await entityFixture();
	const at = ctx.now().toISOString();
	const calibration = await enqueueJob(db, at, { kind: CALIBRATION_JOB, payload: "model" });
	const job = await enqueueJob(db, at, { kind: importKind, payload: null });
	for (const id of malformed(calibration.id)) {
		const path = `/settings/face-models/calibration/${encodeURIComponent(id)}`;
		await refuse(path, undefined, 404, "Job not found", "GET");
		await refuse(path, undefined, 404, "Job not found", "DELETE");
	}
	for (const id of malformed(job.id))
		await refuse(
			`/google/import/jobs/${encodeURIComponent(id)}`,
			undefined,
			404,
			"Import job not found",
			"GET",
		);
});

it("leaves a stopped Google link untouched on preview and send", async () => {
	const { ctx, keeper, refuse } = await entityFixture();
	const resourceName = await stoppedLink(ctx, keeper.id);
	for (const personId of malformed(keeper.id))
		for (const preview of [true, false]) {
			await refuse(
				"/google/send-again",
				{ personId, resourceName, preview },
				409,
				"The Google contact changed. Review it again.",
			);
		}
});

it("checks every file and Google decision before applying or queueing any row", async () => {
	const { ctx, keeper, org, refuse } = await entityFixture();
	const bytes = Buffer.from(
		"Name,Email\r\nFirst,first@example.com\r\nSecond,second@example.com\r\n",
	);
	const { fileSha256 } = await previewImport(ctx, bytes, {});
	const invalid = [
		...malformed(keeper.id).map((personId) => ({ action: "merge", personId })),
		...malformed(org.id).flatMap((id) => [
			{ action: "new", organizationIds: [null, id] },
			{ action: "merge", personId: keeper.id, organizationIds: [id] },
		]),
	];
	for (const choice of invalid) {
		const decisions = [
			{ position: 1, action: "new" },
			{ position: 2, ...choice },
		];
		const form = new FormData();
		form.set("file", new File([bytes], "contacts.csv"));
		form.set("fileSha256", fileSha256);
		form.set("decisions", JSON.stringify(decisions));
		await refuse("/import/apply", form, 400, shapeError);
		await refuse("/google/import/apply", { previewId: "preview", decisions }, 400, shapeError);
	}
});

it("checks person and identity downloads and each scan sheet card", async () => {
	const { keeper, role, card, refuse } = await entityFixture();
	for (const id of malformed(keeper.id)) {
		const path = `/people/${encodeURIComponent(id)}`;
		await refuse(`${path}/contact.vcf`, undefined, 404, "Person not found", "GET");
		await refuse(
			`${path}/identities/${role.id}/card.svg`,
			undefined,
			404,
			"Person not found",
			"GET",
		);
	}
	for (const id of malformed(role.id)) {
		const path = `/people/${keeper.id}/identities/${encodeURIComponent(id)}`;
		for (const file of ["contact.vcf", "card.svg", "card.png", "card-sheet.pdf"])
			await refuse(`${path}/${file}`, undefined, 404, `Identity ${id} not found`, "GET");
	}
	for (const id of malformed(card.id))
		await refuse(
			`/print/scan-sheet.pdf?cards=${card.id},${encodeURIComponent(id)}`,
			undefined,
			404,
			`Card ${id} not found`,
			"GET",
		);
});

it("reads ID lists with spaces around the commas, as v0.1.0 did", async () => {
	const { client, keeper, source, card } = await entityFixture();
	const get = (path: string) => client.request(`/api${path}`);
	for (const ids of [
		`${keeper.id},${source.id}`,
		`${keeper.id},%20${source.id}`,
		`${keeper.id}%20,${source.id}`,
	]) {
		const response = await get(`/export/contacts.json?ids=${ids}`);
		expect(response.status, ids).toBe(200);
		expect(parseJsonExport(await response.text()).people.map((p) => p.id)).toEqual([
			keeper.id,
			source.id,
		]);
	}
	for (const cards of [`${card.id},${card.id}`, `${card.id},%20${card.id}`]) {
		const response = await get(`/print/scan-sheet.pdf?cards=${cards}`);
		expect(response.status, cards).toBe(200);
		await response.arrayBuffer();
	}
	// A blank entry is still refused rather than skipped.
	expect((await get(`/export/contacts.json?ids=${keeper.id},%20,${source.id}`)).status).toBe(400);
});

it("skips unknown export IDs and never broadens an empty selection", async () => {
	const { client, db, keeper, source, tag, org } = await entityFixture();
	const before = await snapshot(db);
	async function check(body: Record<string, string | string[]>, expected: string[]) {
		const path = "/api/export/contacts.json";
		const query = new URLSearchParams();
		for (const [key, value] of Object.entries(body)) query.set(key, String(value));
		for (const response of [
			await client.request(`${path}?${query}`),
			await client.request(path, { method: "POST", body: JSON.stringify(body) }),
		]) {
			expect(response.status).toBe(200);
			expect(parseJsonExport(await response.text()).people.map((p) => p.id)).toEqual(expected);
		}
	}
	for (const id of malformed(keeper.id)) {
		await check({ ids: [id] }, []);
		await check({ ids: [source.id, id] }, [source.id]);
	}
	// List entries are trimmed, as in v0.1.0.
	await check({ ids: [`${keeper.id} `] }, [keeper.id]);
	await check({ ids: [source.id, ` ${keeper.id}`] }, [source.id, keeper.id]);
	for (const id of malformed(org.id)) await check({ organizationId: id }, []);
	for (const id of malformed(tag.id)) {
		await check({ tagIds: [id] }, []);
		await check({ ids: [keeper.id], tagIds: [id] }, [keeper.id]);
	}
	expect(await snapshot(db)).toEqual(before);
});

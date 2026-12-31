import { loadavg } from "node:os";
import { enqueueJob } from "../../src/server/jobs/queue.ts";
import { AppError } from "../../src/shared/errors.ts";
import { newId } from "../../src/shared/ids.ts";
import { signedInApp } from "../../test/helpers/http.ts";
import { createTestRuntime, TEST_DIALECT } from "../../test/helpers/runtime.ts";
import { waitingDrafts } from "../../test/helpers/waiting.ts";
import { seedPeople } from "./data.ts";
import { environment, measure } from "./harness.ts";

const runtime = await createTestRuntime();
try {
	process.stdout.write(
		`${JSON.stringify({ ...(await environment()), dialect: TEST_DIALECT, load: loadavg() })}\n`,
	);
	const { db, now } = runtime.ctx;
	const client = await signedInApp(runtime);
	const first = await seedPeople(runtime, 5000);
	const ids = await waitingDrafts(runtime, 10000);
	const cardId = ids[0];
	if (!cardId) throw new AppError("internal", "Missing card");
	async function time(path: string, waiting?: number) {
		const { last, timing } = await measure(
			waiting ? `${path} ${waiting}` : path,
			async () => {
				const result = await client.request(
					path,
					waiting
						? {
								method: "POST",
								headers: { "Content-Type": "application/json" },
								body: JSON.stringify({ includeFailed: false }),
							}
						: {},
				);
				if (result.status !== 200) throw new AppError("internal", `${path} ${result.status}`);
				return result.arrayBuffer();
			},
			{
				warmup: 1,
				runs: 5,
				before: async () => {
					if (!waiting) return;
					await db.deleteFrom("job").where("kind", "=", "card.read").execute();
					await db
						.updateTable("card")
						.set({ extraction_status: "skipped" })
						.where("id", "<=", ids[waiting - 1] ?? "")
						.execute();
				},
			},
		);
		const body = JSON.parse(Buffer.from(last).toString());
		if (
			(waiting && body.queued !== waiting) ||
			(path.endsWith("/research") && (!body.running || body.items.length !== 50)) ||
			(path === "/api/dashboard" && (body.counts.people !== 5000 || body.counts.cards !== 10000)) ||
			(path === "/api/people" && body.items.length !== 50)
		)
			throw new AppError("internal", `Unexpected response for ${path}`);
		process.stdout.write(
			`${JSON.stringify({ ...timing, bytes: last.byteLength, load: loadavg() })}\n`,
		);
	}
	await time("/api/dashboard");
	await time("/api/people");
	const at = now().toISOString();
	await db
		.updateTable("card")
		.set({ status: "confirmed", confirmed_at: at, person_id: first.id })
		.where("id", "=", cardId)
		.execute();
	await db
		.insertInto("card_research")
		.values(
			Array.from({ length: 50 }, (_, i) => ({
				id: newId(),
				card_id: cardId,
				person_id: first.id,
				version: i + 1,
				status: "done" as const,
				reason: null,
				provider: "openai" as const,
				model: "bench",
				created_at: at,
				accepted_json: null,
				query_json: JSON.stringify({
					name: first.name,
					organization: { local: "星雲工坊", latin: "Nebula Studio" },
					titles: [{ local: "設計師", latin: "Designer" }],
				}),
				findings_json: JSON.stringify(
					Array.from({ length: 3 }, (_, j) => ({
						text: "Quill 1 designed a fictional exhibit for Nebula Studio.",
						sources: [{ title: `Exhibit ${j}`, url: `https://example.test/exhibits/${j}` }],
					})),
				),
			})),
		)
		.execute();
	await enqueueJob(db, at, {
		kind: "card.research",
		payload: { cardId },
		dedupeKey: `card.research:${cardId}`,
	});
	await time(`/api/cards/${cardId}/research`);
	await db
		.updateTable("card")
		.set({ status: "draft", confirmed_at: null, person_id: null })
		.where("id", "=", cardId)
		.execute();
	await db.updateTable("card").set({ extraction_status: "done" }).execute();
	for (const count of [2000, 10000]) await time("/api/cards/read-waiting", count);
} finally {
	await runtime.dispose();
}

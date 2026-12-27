# Backup fixtures

## `v0.1.0.zip`

A backup written by the released v0.1.0 server (tag `v0.1.0`, commit `6735882`). Tests use it to prove that a backup made by
an older version still restores after an upgrade. Do not edit or regenerate it: its value is that an old release wrote it.

- Size 3 676 321 bytes, SHA-256 `f6b18770682617cbee002221acc24027a61e68c44269c2a4fc19e4cce0126107`.
- Manifest: `appVersion` 0.1.0, `schemaVersion` `0001_initial`, 93 blobs (3 607 442 bytes), no missing blobs.
- Rows: person 13 (one merged, one archived), organization 9, card 13, identity 15, identity_title 13, contact_point 42,
  card_image 22, card_identity 10, qr_payload 1, person_photo 12, face 12, face_rejection 1, tag 13, person_tag 19,
  review_item 8, change_log 71, setting 1, api_token 1 (the token's hash only).

All content is synthetic. It is the showcase network from `tools/showcase/seed.ts`: invented names, `example.com` /
`example.net` / `example.org` addresses, `0900-000-0xx` phone numbers, card images drawn by the showcase, and face photos that
blend three to five public-domain portraits from `test/fixtures/faces` (each blend was checked to match none of its sources).
No real contact is in it.

### How it was made

In a checkout of `v0.1.0`, the script below was saved as `tools/showcase/make-backup.ts` and run with
`node tools/showcase/make-backup.ts v0.1.0.zip`. It starts the real v0.1.0 server with the mock AI provider, seeds the
showcase network through the HTTP API, adds the states the seed leaves out (a merged pair, a rejected face match, an archived
person, a "contacted today" entry, and the owner's own digital card PNG uploaded back as a card so a QR payload exists) and
saves `GET /api/backup`.

```ts
// Throwaway: runs in a v0.1.0 checkout. Starts the real v0.1.0 server with the mock AI provider, seeds the
// synthetic showcase network through the HTTP API, adds the states the seed leaves out (a merged pair, a
// rejected face, an archived person, a card with a QR code, a contact log entry) and saves GET /api/backup.
import { setTimeout as delay } from "node:timers/promises";
import { writeFile } from "node:fs/promises";
import { type APIResponse, request } from "@playwright/test";
import { startE2EServer } from "../../test/e2e/support/server.ts";
import { seed } from "./seed.ts";

const out = process.argv[2];
if (!out) throw new Error("usage: make-backup.ts <out.zip>");
async function json(res: APIResponse): Promise<any> {
	if (!res.ok()) throw new Error(`${res.url()} returned ${res.status()} ${await res.text()}`);
	return res.status() === 204 ? null : res.json();
}
const server = await startE2EServer();
try {
	const api = await request.newContext({ baseURL: server.url, extraHTTPHeaders: { Origin: server.url } });
	const { ids } = await seed(api, server);
	const open = await json(await api.get("/api/review?status=open&limit=50"));
	const pair = open.items.find((i: any) => i.kind === "duplicate_person" && i.payload.scope !== "card");
	const face = open.items.find((i: any) => i.kind === "face_match");
	if (!pair?.payload.personIds?.[0] || !face) throw new Error(`review items missing ${JSON.stringify(open.counts)}`);
	await json(await api.post(`/api/review/${pair.id}/answer`, { data: { action: "merge", keepPersonId: pair.payload.personIds[0] } }));
	await json(await api.post(`/api/review/${face.id}/answer`, { data: { action: "reject_face" } }));
	const list = await json(await api.get("/api/people?limit=100"));
	const others = list.items.filter((p: any) => !p.isSelf && p.id !== ids.person && !pair.payload.personIds.includes(p.id) && p.status !== "merged");
	const archived = others.at(-1);
	await json(await api.post(`/api/people/${archived.id}/archive`));
	await json(await api.post(`/api/people/${ids.person}/contacted`, { data: { date: null, followup: null } }));
	const self = (await json(await api.get("/api/self"))).person;
	const identity = self.identities[0];
	const png = await api.get(`/api/people/${self.id}/identities/${identity.id}/card.png?qr=full`);
	if (!png.ok()) throw new Error(`card.png ${png.status()}`);
	const card = await json(
		await api.post("/api/cards", { multipart: { front: { name: "own-card.png", mimeType: "image/png", buffer: await png.body() } } }),
	);
	let detail: any;
	for (const deadline = Date.now() + 60_000; Date.now() < deadline; await delay(150)) {
		detail = await json(await api.get(`/api/cards/${card.id}`));
		if (["ready", "failed"].includes(detail.processStatus) && !["pending", "running"].includes(detail.extractionStatus)) break;
	}
	process.stdout.write(`qr card ${card.id}: process ${detail.processStatus}, extraction ${detail.extractionStatus}\n`);
	const res = await api.get("/api/backup");
	if (!res.ok()) throw new Error(`backup ${res.status()} ${await res.text()}`);
	const body = await res.body();
	await writeFile(out, body);
	process.stdout.write(`backup ${body.length} bytes, ${res.headers()["content-disposition"]}\n`);
	await api.dispose();
} finally {
	await server.stop();
}
```

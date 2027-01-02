import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { launchService } from "./runtime.mjs";

const runtime = process.env.DESKTOP_RUNTIME ?? join(import.meta.dirname, "stage");
const { version } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));

test("desktop bundles a private local server and retains setup on restart", {
	timeout: 90_000,
}, async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "My Network Desktop "));
	t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 4 }));
	const lock = join(dir, "mynetwork.lock");
	const service = launchService(runtime, dir);
	let origin;
	try {
		const { url, faces } = await service.ready;
		const setup = new URL(url);
		origin = setup.origin;
		assert.equal(faces, "ready");
		assert.equal(setup.hostname, "127.0.0.1");
		assert.equal(setup.pathname, "/setup");
		assert.ok(setup.hash.startsWith("#code="));
		assert.equal(existsSync(lock), true);
		const health = await fetch(`${origin}/api/health`);
		assert.deepEqual(await health.json(), { status: "ok", backend: "local", version });
		assert.equal((await fetch(`${origin}/`)).status, 200);
		const worker = await fetch(`${origin}/ocr/worker.min.js`);
		assert.equal(worker.status, 200);
		assert.match(worker.headers.get("content-type"), /javascript/i);
		assert.equal((await fetch(`${origin}/api/people`)).status, 401);
		const other = launchService(runtime, dir);
		try {
			await assert.rejects(other.ready, /locked/);
		} finally {
			await other.close();
		}
		const response = await fetch(`${origin}/api/setup`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Origin: origin },
			body: JSON.stringify({ code: setup.hash.slice(6), passphrase: "desktop-test-only" }),
		});
		assert.equal(response.status, 200);
		assert.equal((await response.json()).authenticated, true);
	} finally {
		assert.equal(await service.close(), 0);
	}
	assert.equal(existsSync(lock), false);
	const restart = launchService(runtime, dir);
	try {
		assert.equal((await restart.ready).url, origin);
		const status = await fetch(`${origin}/api/session`);
		assert.equal((await status.json()).setupRequired, false);
	} finally {
		assert.equal(await restart.close(), 0);
	}
	assert.equal(existsSync(lock), false);
});

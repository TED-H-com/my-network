import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";
import { InsertQueryNode } from "kysely";
import { beforeEach, expect, it } from "vitest";
import { TEST_PASSPHRASE as passphrase, TEST_COST } from "../../../test/helpers/http.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { Hold, readsTable } from "../../../test/helpers/staging.ts";
import { issueDeviceCookie, verifiedDeviceId } from "./device.ts";
import { hashPassphrase } from "./passphrase.ts";
import { createLoginLimiter } from "./ratelimit.ts";
import { deleteAuthSecret, writeAuthSecret } from "./secrets-store.ts";
import { checkPassphrase, completeSetup, hasPassphrase, issueSetupCode } from "./setup.ts";
import { createApiToken, listApiTokens } from "./tokens.ts";

const at = "2026-12-27T10:00:00.000Z";
const now = new Date(at);
let runtime: TestRuntime;
beforeEach(async () => {
	runtime = await createTestRuntime();
	return () => runtime.dispose();
});

it("refuses setup without an issued code and login without a stored hash", async () => {
	const { db } = runtime.ctx;
	expect(await completeSetup(db, at, { code: "0000-0000-0000", passphrase }, TEST_COST)).toBe(
		false,
	);
	expect(await checkPassphrase(db, passphrase)).toBe(false);
	expect(await hasPassphrase(db)).toBe(false);
});

it("rechecks the setup code inside the write transaction after another process replaces it", async () => {
	const { db } = runtime.ctx;
	const code = await issueSetupCode(db, at);
	let reads = 0;
	const hold = new Hold((node) => readsTable("auth_secret")(node) && ++reads === 2);
	const setup = completeSetup(db.withPlugin(hold), at, { code, passphrase }, TEST_COST);
	await hold.reached;
	const fresh = await issueSetupCode(db, at);
	hold.release();
	expect(await setup).toBe(false);
	expect(await hasPassphrase(db)).toBe(false);
	expect(await completeSetup(db, at, { code: fresh, passphrase }, TEST_COST)).toBe(true);
});

it("treats a valid JSON secret of the wrong shape as damaged, not an unset passphrase", async () => {
	const { db } = runtime.ctx;
	await writeAuthSecret(db, "passphrase", { algorithm: "scrypt" }, at);
	await expect(checkPassphrase(db, passphrase)).rejects.toMatchObject({
		code: "internal",
		message: 'The stored login secret "passphrase" is damaged',
	});
	expect(await hasPassphrase(db)).toBe(true);
});

it("refuses to issue a device cookie if the winning key disappears before readback", async () => {
	const { db } = runtime.ctx;
	const hold = new Hold(InsertQueryNode.is);
	const issuing = issueDeviceCookie(db.withPlugin(hold), now);
	await hold.reached;
	await deleteAuthSecret(db, "device_key");
	hold.release();
	await expect(issuing).rejects.toMatchObject({
		code: "internal",
		message: "The device key could not be saved",
	});
});

it("treats an unexpired device as unknown when its installation no longer has a key", async () => {
	const { db } = runtime.ctx;
	const cookie = await issueDeviceCookie(db, now);
	await deleteAuthSecret(db, "device_key");
	expect(await verifiedDeviceId(db, cookie, now.getTime())).toBeNull();
	expect(await db.selectFrom("auth_secret").selectAll().execute()).toEqual([]);
});

it("discards a derivation cancelled after dispatch and lets the next check proceed", async () => {
	const cancel = new AbortController();
	const hashing = hashPassphrase(passphrase, TEST_COST, cancel.signal);
	// Derivation starts on the gate's next microtask. The native callback runs on a later turn.
	await Promise.resolve();
	cancel.abort();
	await expect(hashing).rejects.toMatchObject({ code: "bad_request", message: "Cancelled" });
	expect(await hashPassphrase(passphrase, TEST_COST)).toMatchObject({
		algorithm: "scrypt",
		...TEST_COST,
	});
});

it("limits trimmed API token names to 80 characters even outside the HTTP schema", async () => {
	const { db } = runtime.ctx;
	const name = "讀".repeat(80);
	await expect(createApiToken(db, at, { name: `${name}者`, scope: "read" })).rejects.toMatchObject({
		code: "bad_request",
		message: "The token name is too long",
	});
	const { view } = await createApiToken(db, at, { name: ` ${name} `, scope: "read" });
	expect(await listApiTokens(db)).toEqual([{ ...view, name }]);
});

it("clearing an unknown device's failure history leaves other lockouts intact", () => {
	const { devices } = createLoginLimiter({ perDevice: 1 });
	devices.check("phone", 0);
	devices.fail("phone", 0);
	devices.succeed("laptop");
	expect(() => devices.check("phone", 1)).toThrow(/Too many failed attempts/);
	expect(() => devices.check("laptop", 1)).not.toThrow();
	devices.release("laptop");
});

it.runIf(process.platform === "linux" && existsSync("/usr/bin/prlimit"))(
	"propagates a native scrypt allocation failure and releases the queue",
	async () => {
		// Linux enforces RLIMIT_DATA for anonymous mappings. Limit only the child to
		// 1 GiB, below the 2 GiB the first valid cost requires, before starting Node.
		const script = `
		import { hashPassphrase } from "./src/server/auth/passphrase.ts";
		const phrase = ${JSON.stringify(passphrase)};
		try {
			await hashPassphrase(phrase, {N: 2 ** 20, r: 16, p: 1});
		} catch (error) {
			console.log(error.message);
		}
		console.log((await hashPassphrase(phrase, ${JSON.stringify(TEST_COST)})).algorithm);
	`;
		const { stdout } = await promisify(execFile)(
			"/usr/bin/prlimit",
			[`--data=${2 ** 30}`, process.execPath, "--input-type=module", "-e", script],
			{ env: { ...process.env, UV_THREADPOOL_SIZE: "1" } },
		);
		// OpenSSL words the failure differently across Node versions (22: "Deriving bits failed").
		expect(stdout.trim().split("\n")).toEqual([
			expect.stringMatching(/malloc failure|memory|deriving bits failed/i),
			"scrypt",
		]);
	},
);

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

describe("scripts/supabase-test.sh", () => {
	const script = resolve("scripts/supabase-test.sh");
	const db = "postgresql://postgres:postgres@127.0.0.1:55922/postgres";
	const variables = [
		"MYNETWORK_TEST_SUPABASE_URL=http://127.0.0.1:55921",
		"MYNETWORK_TEST_SUPABASE_SERVICE_KEY=local-test-key",
		`MYNETWORK_TEST_SUPABASE_DB_URL=${db}`,
	];
	const status = [...variables, "JWT_SECRET=other", "MYNETWORK_TEST_EXTRA=other"]
		.map((line) => line.replace(/=(.*)$/, '="$1"'))
		.join("\n");
	let dir: string;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "mn-supabase-"));
		writeFileSync(
			join(dir, "docker"),
			`#!/bin/sh
echo "docker $*" >> "$LOG"
if [ "$2" = inspect ]; then
	[ -n "$NETWORK" ] || exit 1
	echo "$NETWORK"
fi
`,
			{ mode: 0o755 },
		);
		writeFileSync(
			join(dir, "npx"),
			`#!/bin/sh
[ -f test/supabase/supabase/config.jsonc ] || exit 2
if [ "$1" = vitest ]; then
	echo "$* require=$MYNETWORK_REQUIRE_SUPABASE pg=$MYNETWORK_TEST_PG_URL" >> "$LOG"
	exit 0
fi
echo "$*" >> "$LOG"
case "$3" in
	status) [ -n "$STATUS" ] || exit 1; echo "$STATUS" ;;
	start) echo local-test-key; echo local-test-key >&2 ;;
	stop) ;;
	*) exit 2 ;;
esac
`,
			{ mode: 0o755 },
		);
	});

	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	function run(command: string, env: Record<string, string> = {}, expected = 0) {
		const log = join(dir, "calls");
		const result = spawnSync("bash", [script, ...command.split(" ")], {
			cwd: dir,
			encoding: "utf8",
			env: {
				PATH: `${dir}:/usr/bin:/bin`,
				LOG: log,
				GITHUB_ENV: join(dir, "env"),
				STATUS: status,
				NETWORK: "bridge 127.0.0.1 4",
				...env,
			},
		});
		expect(result.status, result.stderr).toBe(expected);
		return { ...result, calls: readFileSync(log, "utf8") };
	}

	it("creates the loopback network and starts without printing keys", () => {
		const { calls, stdout, stderr } = run("up", { NETWORK: "", STATUS: "" });
		expect(calls).toContain(
			"network create -o com.docker.network.bridge.host_binding_ipv4=127.0.0.1 my-network-test-net",
		);
		expect(calls).toContain(
			"start --agent no --workdir test/supabase --network-id my-network-test-net -x realtime,imgproxy,mailpit,postgrest,postgres-meta,studio,edge-runtime,logflare,vector,supavisor",
		);
		expect(stdout + stderr).not.toContain("local-test-key");
	});

	it("reuses a running stack without restarting it", () => {
		const { calls, stdout } = run("up");
		expect(stdout).toContain("already running");
		expect(calls).not.toMatch(/network create| start /);
	});

	it("refuses a network that publishes ports to the LAN", () => {
		const { calls } = run("up", { NETWORK: "bridge 0.0.0.0 0", STATUS: "" }, 1);
		expect(calls).not.toContain(" start ");
	});

	it("reports running and stopped states without credentials", () => {
		expect(run("status").stdout).toBe("Supabase test stack is running.\n");
		expect(run("status", { STATUS: "" }, 1).stderr).toContain("not running");
	});

	it("prints just the shell exports", () => {
		expect(run("env").stdout.trim().split("\n")).toEqual(
			variables.map((line) => `export ${line.replace(/=(.*)$/, '="$1"')}`),
		);
	});

	it("masks the key and appends just the test variables to GITHUB_ENV", () => {
		const file = join(dir, "env");
		writeFileSync(file, "KEEP=yes\n");
		expect(run("env --github-env").stdout).toBe("::add-mask::local-test-key\n");
		expect(readFileSync(file, "utf8")).toBe(`KEEP=yes\n${variables.join("\n")}\n`);
	});

	it("rejects incomplete CLI output even with inherited credentials", () => {
		const { stdout, stderr } = run(
			"env",
			{ STATUS: status.replace(db, ""), MYNETWORK_TEST_SUPABASE_DB_URL: db },
			1,
		);
		expect(stdout).toBe("");
		expect(stderr).toContain("MYNETWORK_TEST_SUPABASE_DB_URL");
	});

	it("requires Supabase in both runs and uses its Postgres for the full suite", () => {
		const { calls } = run("test", { MYNETWORK_TEST_PG_URL: "inherited" });
		expect(calls).toContain(
			`vitest run test/integration/supabase.test.ts require=1 pg=\nvitest run require=1 pg=${db}\n`,
		);
	});

	it("fails before Vitest when the stack is stopped", () => {
		const { calls, stderr } = run("test", { STATUS: "" }, 1);
		expect(stderr).toContain("npm run test:supabase:up");
		expect(calls).not.toContain("vitest");
	});

	it.each(["bridge 127.0.0.1 0", "bridge 127.0.0.1 1", "bridge 0.0.0.0 0", ""])(
		"stops without backup and removes only an empty test network (%s)",
		(network) => {
			const { calls } = run("down", { NETWORK: network });
			expect(calls).toContain("stop --agent no --workdir test/supabase --no-backup");
			expect(calls.includes("network rm my-network-test-net")).toBe(
				network === "bridge 127.0.0.1 0",
			);
		},
	);
});

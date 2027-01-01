import { spawnSync } from "node:child_process";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

describe("installer", () => {
	let project: string;
	const settings = "MYNETWORK_TIME_ZONE=Asia/Taipei\n";

	beforeAll(() => {
		project = mkdtempSync(join(tmpdir(), "mn-install-"));
		mkdirSync(join(project, "scripts"));
		for (const file of ["scripts/install.sh", "compose.yaml", ".env.example"]) {
			copyFileSync(file, join(project, file));
		}
		writeFileSync(join(project, ".env"), settings);
		writeFileSync(
			join(project, "docker"),
			`#!/bin/sh
if [ -n "$DOCKER_LOG" ]; then echo "$*" >> "$DOCKER_LOG"; fi
if [ -n "$FAKE_START" ]; then
	case "$*" in
		"info"|"compose config --quiet"|"compose up "*) exit 0 ;;
		"compose config --environment") echo MYNETWORK_HOST_PORT=9123; exit 0 ;;
		"compose logs "*)
			echo "    1111-1111-1111"
			echo "My Network is running at http://127.0.0.1:8787"
			if [ "$FAKE_START" != "configured" ]; then echo "    ABCD-EFGH-JKMN"; fi
			exit 0 ;;
		"compose exec -T my-network mynetwork setup-link "*)
			[ "$FAKE_START" != "failed" ] || exit 1
			exec "$NODE_BIN" "$CLI_MAIN" setup-link "$7" ;;
	esac
fi
[ "$*" = "compose version --short" ] || exit 1
[ "$FAKE_COMPOSE_VERSION" != "fail" ] || exit 1
printf '%s\\n' "$FAKE_COMPOSE_VERSION"
`,
			{ mode: 0o755 },
		);
	});

	afterAll(() => {
		rmSync(project, { recursive: true, force: true });
	});

	it("rejects --time-zone with an existing .env before invoking Docker", () => {
		const log = join(project, "docker.log");
		const result = spawnSync("bash", ["install.sh", "--yes", "--time-zone", "UTC"], {
			cwd: join(project, "scripts"),
			encoding: "utf8",
			env: { PATH: `${project}:/usr/bin:/bin`, DOCKER_LOG: log },
		});
		expect(result.status).toBe(1);
		expect(result.stderr.trim()).toMatch(
			/^.*MYNETWORK_TIME_ZONE.*\.env.*recreate the container.*$/,
		);
		expect(result.stdout).toBe("");
		expect(existsSync(log)).toBe(false);
		expect(readFileSync(join(project, ".env"), "utf8")).toBe(settings);
	});

	function runInstaller(version: string) {
		const { status, stderr } = spawnSync("bash", ["scripts/install.sh", "--yes"], {
			cwd: project,
			encoding: "utf8",
			env: { PATH: `${project}:/usr/bin:/bin`, FAKE_COMPOSE_VERSION: version },
		});
		expect(status, stderr).toBe(1);
		return stderr.trim();
	}

	it.each(["5.8.1", "v2.40.3", "2.24.0", "3.0.0", "2.24.0-desktop.1", "v08.0.0"])(
		"accepts %s and reaches docker info",
		(version) => {
			const error = runInstaller(version);
			expect(error).toContain("Start Docker and run 'docker info'");
			expect(error).not.toContain("is required");
		},
	);

	it.each(["2.23.9", "1.29.2", "2.08.0", "garbage", "3.0"])("rejects %s", (version) => {
		expect(runInstaller(version)).toBe(
			`Docker Compose v2.24 or newer is required (found ${version}).`,
		);
	});

	it("explains how to install Compose when the version command fails", () => {
		expect(runInstaller("fail")).toBe("Install the Docker Compose plugin, v2.24 or newer.");
	});

	function install(state: string, ...args: string[]) {
		const log = join(project, "start.log");
		writeFileSync(log, "");
		const result = spawnSync("bash", ["scripts/install.sh", "--yes", ...args], {
			cwd: project,
			encoding: "utf8",
			env: {
				PATH: `${project}:/usr/bin:/bin`,
				FAKE_COMPOSE_VERSION: "2.40.3",
				FAKE_START: state,
				DOCKER_LOG: log,
				NODE_BIN: process.execPath,
				CLI_MAIN: resolve("src/cli/main.ts"),
			},
			timeout: 25000,
		});
		expect(readFileSync(join(project, ".env"), "utf8")).toBe(settings);
		const calls = readFileSync(log, "utf8");
		expect(calls).not.toContain("ABCD-EFGH-JKMN");
		expect(result.stdout).not.toContain("1111-1111-1111");
		return { ...result, calls };
	}

	it.each([
		{ args: [], origin: "http://127.0.0.1:9123", qr: false },
		{ args: ["--bind", "::"], origin: "http://[::1]:9123", qr: false },
		{
			args: ["--bind", "192.168.1.22", "--port", "9111"],
			origin: "http://192.168.1.22:9111",
			qr: true,
		},
		{
			args: ["--bind", "0.0.0.0", "--setup-origin", "https://my.example"],
			origin: "https://my.example",
			qr: true,
		},
	])("prints only the latest private link on $origin", ({ args, origin, qr }) => {
		const result = install("new", ...args);
		expect(result.status, result.stderr).toBe(0);
		expect(result.stderr).toBe("");
		expect(result.stdout).toContain(`${origin}/setup#code=ABCD-EFGH-JKMN`);
		expect(result.stdout.includes("▀")).toBe(qr);
		expect(result.stdout).toContain("One-time setup code: ABCD-EFGH-JKMN");
	});

	it("leaves manual setup available if exec fails", () => {
		const result = install("failed");
		expect(result.status).toBe(0);
		expect(result.stderr).toContain("Use the one-time code below");
		expect(result.stdout).toContain("One-time setup code: ABCD-EFGH-JKMN");
	});

	it.each([
		"https://ted:private@my.example",
		"https://my.example/setup#code=private",
		"https://my.example:99999",
	])("rejects an invalid setup origin without forwarding it to Docker", (origin) => {
		const result = install("new", "--setup-origin", origin);
		expect(result.status).toBe(1);
		expect(result.calls).toBe("");
		expect(result.stderr).not.toContain("private");
	});

	it("never reuses a previous run’s code when setup has finished", () => {
		const result = install("configured");
		expect(result.status).toBe(0);
		expect(result.stdout).toContain("No new setup code");
		expect(result.calls).not.toContain("compose exec");
	});
});

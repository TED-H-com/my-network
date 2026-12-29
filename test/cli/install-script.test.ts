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
import { join } from "node:path";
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
});

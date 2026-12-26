import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

describe("installer Compose version check", () => {
	const hadEnv = existsSync(".env");
	let bin: string;

	beforeAll(() => {
		bin = mkdtempSync(join(tmpdir(), "mn-install-"));
		writeFileSync(
			join(bin, "docker"),
			`#!/bin/sh
[ "$*" = "compose version --short" ] || exit 1
[ "$FAKE_COMPOSE_VERSION" != "fail" ] || exit 1
printf '%s\\n' "$FAKE_COMPOSE_VERSION"
`,
			{ mode: 0o755 },
		);
	});

	afterAll(() => {
		rmSync(bin, { recursive: true, force: true });
		if (!hadEnv) expect(existsSync(".env")).toBe(false);
	});

	function runInstaller(version: string) {
		const { status, stderr } = spawnSync("bash", ["scripts/install.sh", "--yes"], {
			encoding: "utf8",
			env: { PATH: `${bin}:/usr/bin:/bin`, FAKE_COMPOSE_VERSION: version },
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

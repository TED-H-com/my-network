import { spawnSync } from "node:child_process";
import { readdir } from "node:fs/promises";
import { resolve } from "node:path";
import sharp from "sharp";
import { expect, it } from "vitest";
import { setupLink } from "../../src/cli/setup-link.ts";
import { decodeCodes } from "../../src/server/qr/decode.ts";
import { startE2EServer } from "../e2e/support/server.ts";
import { cliDir, cliEnv } from "../helpers/cli.ts";

const code = "0123-4567-YZAB";

it.each([
	"http://127.0.0.1:8787",
	"http://127.42.0.2",
	"https://localhost",
	"https://cards.localhost.",
	"http://[::1]",
	"http://[::ffff:7f00:1]:8080",
])("prints a private link without a phone QR for %s", (origin) => {
	expect(setupLink(origin, "oi23 4567 yzab")).toEqual({
		url: `${origin}/setup#code=${code}`,
		qr: null,
	});
});

it.each([
	"cards.example",
	"http://",
	"http://0.0.0.0",
	"http://[::]",
	"http://[::ffff:0.0.0.0]",
	"http://example.org:0",
	"http://example.org:",
	"https://example.org:65536",
	"https://example.org/#",
	"http://@cards.example",
	"https://ted:password@cards.example",
	"https://example.org?",
	"https://example.org?q=1",
	"https://example.org/setup",
	"https://example.org/../",
	"https://example.org\\home",
	"https://example..org",
	"https://example.org\ninjected",
	"file:///tmp/",
	"javascript:alert(1)",
])("rejects a malformed setup origin %j", (origin) => {
	expect(() => setupLink(origin, code)).toThrow("HTTP or HTTPS origin");
});

it.each(["short", "0123-4567-YZAU", "0123#4567#YZAB", code + code, `${code}\nXYZ`])(
	"rejects invalid setup code %j",
	(input) => {
		expect(() => setupLink("https://cards.example", input)).toThrow("12-character");
	},
);

function run(cwd: string, origin: string, input: string) {
	return spawnSync(process.execPath, [resolve("src/cli/main.ts"), "setup-link", origin], {
		cwd,
		input,
		encoding: "utf8",
		env: cliEnv({ MYNETWORK_BACKEND: "supabase" }),
		timeout: 25000,
	});
}

it("reads from stdin without loading an installation and prints a scannable terminal QR", async () => {
	const dir = await cliDir();
	const result = run(dir, "https://Cards.example:443/", "01234567yzab\n");
	expect(result.status, result.stderr).toBe(0);
	expect(result.stderr).toBe("");
	expect(await readdir(dir)).toEqual([]);
	const [, url, ...terminal] = result.stdout.trimEnd().split("\n");
	expect(url).toBe(`https://cards.example/setup#code=${code}`);
	// Render the actual Unicode half blocks into pixels and decode independently.
	const lines = terminal.map((line) =>
		line.replaceAll("\x1b[30;107m", "").replaceAll("\x1b[0m", ""),
	);
	const width = lines[0]?.length ?? 0;
	expect(width).toBeGreaterThan(20);
	expect(width).toBeLessThan(60);
	const pixels = lines.flatMap((line) => {
		expect(line).toHaveLength(width);
		return [
			...Array.from(line, (c) => ("█▀".includes(c) ? 0 : 255)),
			...Array.from(line, (c) => ("█▄".includes(c) ? 0 : 255)),
		];
	});
	const height = lines.length * 2;
	const image = await sharp(Buffer.from(pixels), { raw: { width, height, channels: 1 } })
		.resize(width * 8, height * 8, { kernel: "nearest" })
		.png()
		.toBuffer();
	expect(await decodeCodes(image)).toEqual([{ format: "QRCode", text: url }]);
});

it.each([
	["https://private@cards.example", code],
	["https://cards.example", "private"],
	["https://cards.example", ""],
])("keeps invalid input out of CLI diagnostics", async (origin, input) => {
	const result = run(await cliDir(), origin, input);
	expect(result.status).toBe(1);
	expect(result.stdout).toBe("");
	expect(result.stderr).toContain("mynetwork:");
	expect(result.stderr).not.toContain("private");
	expect(result.stderr).not.toContain(code);
});

it.each(["0", "1"])(
	"serve preserves manual setup and keeps links out of container logs (%s)",
	async (container) => {
		const server = await startE2EServer({
			env: {
				MYNETWORK_CONTAINER: container,
				MYNETWORK_FACE_MODELS: "off",
				MYNETWORK_PUBLIC_URL: "https://cards.example",
			},
		});
		try {
			const output = server.output();
			expect(output).toContain(`    ${server.setupCode}`);
			expect(output).not.toContain("▀");
			if (container === "1") {
				expect(output).not.toContain("#code=");
				expect(output.split(server.setupCode)).toHaveLength(2);
			} else {
				expect(output).toContain(`${server.url}/setup#code=${server.setupCode}`);
			}
		} finally {
			await server.stop();
		}
	},
);

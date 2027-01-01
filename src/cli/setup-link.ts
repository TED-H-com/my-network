import { BlockList } from "node:net";
import QRCode from "qrcode";
import { normalizeSetupCode } from "../server/auth/setup.ts";
import { badRequest } from "../shared/errors.ts";

const loopback = new BlockList();
loopback.addSubnet("127.0.0.0", 8);
loopback.addAddress("::1", "ipv6");

function validDomain(host: string) {
	return (
		host.length <= 253 &&
		host
			.split(".")
			.every(
				(label) =>
					label.length > 0 && label.length <= 63 && !label.startsWith("-") && !label.endsWith("-"),
			)
	);
}

function setupOrigin(value: string) {
	// Check the original spelling too. URL strips empty credentials, dot paths and empty queries.
	const parsed = URL.parse(value);
	const host = parsed?.hostname.replace(/\.$/, "") ?? "";
	if (
		!parsed ||
		!/^https?:\/\/(?:[a-z0-9.-]+|\[[a-f0-9:.]+\])(?::\d{1,5})?\/?$/i.test(value) ||
		!host ||
		host === "0.0.0.0" ||
		host === "[::]" ||
		host === "[::ffff:0:0]" ||
		parsed.port === "0" ||
		(!host.startsWith("[") && !validDomain(host))
	)
		throw badRequest(
			"Use an HTTP or HTTPS origin with a reachable host and no path, credentials, query or fragment.",
		);
	const local =
		host === "localhost" ||
		host.endsWith(".localhost") ||
		(host.startsWith("[") ? loopback.check(host.slice(1, -1), "ipv6") : loopback.check(host));
	return { origin: parsed.origin, local };
}

// Pack two module rows per character. Keep a four-module quiet zone and a white
// background even on dark terminals, without fetching or saving a QR image.
function terminalQr(url: string) {
	const { size, data } = QRCode.create(url).modules;
	const cell = (x: number, y: number) =>
		x >= 0 && x < size && y >= 0 && y < size && data[y * size + x] ? 1 : 0;
	const lines = [];
	for (let y = -4; y < size + 4; y += 2) {
		let line = "";
		for (let x = -4; x < size + 4; x++) line += " ▀▄█"[cell(x, y) + 2 * cell(x, y + 1)];
		lines.push(`\x1b[30;107m${line}\x1b[0m`);
	}
	return lines.join("\n");
}

/** Format an existing code locally. No lookup, issuance, verification or request. */
export function setupLink(address: string, input: string) {
	const { origin, local } = setupOrigin(address);
	const value = input.trim();
	const code = normalizeSetupCode(value);
	if (
		!/^[a-z0-9]{4}(?:[- ]?[a-z0-9]{4}){2}$/i.test(value) ||
		!/^[0-9A-HJKMNP-TV-Z]{12}$/.test(code)
	)
		throw badRequest("Enter the current 12-character setup code on stdin.");
	const url = `${origin}/setup#code=${code.slice(0, 4)}-${code.slice(4, 8)}-${code.slice(8)}`;
	return { url, qr: local ? null : terminalQr(url) };
}

export function formatSetupLink(address: string, code: string) {
	const { url, qr } = setupLink(address, code);
	return ["Private one-time setup link. Keep it to yourself.", url, qr].filter(Boolean).join("\n");
}

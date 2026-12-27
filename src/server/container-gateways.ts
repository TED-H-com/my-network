import { readFileSync } from "node:fs";
import { SocketAddress } from "node:net";

// Linux route flags: require RTF_UP and RTF_GATEWAY, exclude RTF_REJECT.
function activeGateway(flags: string): boolean {
	if (!/^[0-9a-f]{4,8}$/i.test(flags)) return false;
	return (Number.parseInt(flags, 16) & 0x203) === 0x003;
}

function ipv4Gateway(fields: string[]): string | null {
	// Iface Destination Gateway Flags RefCnt Use Metric Mask MTU Window IRTT
	const [, destination, gateway = "", flags = "", , , , mask] = fields;
	if (fields.length !== 11 || destination !== "00000000" || mask !== "00000000") return null;
	if (!activeGateway(flags) || !/^[0-9a-f]{8}$/i.test(gateway) || gateway === "00000000")
		return null;
	// /proc/net/route lists the least significant byte first on the image's platforms.
	return [...Buffer.from(gateway, "hex").reverse()].join(".");
}

function ipv6Gateway(fields: string[]): string | null {
	// Destination Prefix Source Prefix NextHop Metric RefCnt Use Flags Iface
	const [destination, prefix, , , gateway = "", , , , flags = ""] = fields;
	const zero = "0".repeat(32);
	if (fields.length !== 10 || destination !== zero || prefix !== "00") return null;
	if (!activeGateway(flags) || !/^[0-9a-f]{32}$/i.test(gateway) || gateway === zero) return null;
	// IPv6 is in network byte order. Use Node's compressed form in logs and doctor.
	const address = gateway.replace(/(.{4})(?=.)/g, "$1:");
	return new SocketAddress({ family: "ipv6", address }).address;
}

export function containerGateways(read = (path: string) => readFileSync(path, "utf8")): string[] {
	const gateways: string[] = [];
	for (const [path, parse] of [
		["/proc/net/route", ipv4Gateway],
		["/proc/net/ipv6_route", ipv6Gateway],
	] as const) {
		let table: string;
		try {
			table = read(path);
		} catch {
			// A missing or unreadable table grants no trust for this family.
			continue;
		}
		for (const line of table.split("\n")) {
			const gateway = parse(line.trim().split(/\s+/));
			if (gateway !== null) gateways.push(gateway);
		}
	}
	return gateways;
}

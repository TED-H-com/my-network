import { expect, it } from "vitest";
import { containerGateways } from "./container-gateways.ts";

const zero = "0".repeat(32);

it("reads little-endian IPv4 defaults across interfaces and ignores other routes", () => {
	const table = `Iface Destination Gateway Flags RefCnt Use Metric Mask MTU Window IRTT
eth0	00000000	010015AC	0003	0	0	0	00000000	0	0	0
eth0 000015AC 00000000 0001 0 0 0 0000FFFF 0 0 0
eth1 00000000 FE01A8C0 0003 0 0 100 00000000 0 0 0
eth1 00000000 020015AC 0003 0 0 0 00000080 0 0 0`;
	expect(containerGateways((path) => (path === "/proc/net/route" ? table : ""))).toEqual([
		"172.21.0.1",
		"192.168.1.254",
	]);
});

it("reads IPv6 default next hops in network order even without an IPv4 table", () => {
	const table = `${zero} 00 ${zero} 00 ${zero} ffffffff 00000001 00000000 00200200 lo
${zero} 00 ${zero} 00 fe800000000000000000000000000001 00000064 00000000 00000000 00000403 eth0
${zero} 40 ${zero} 00 fe800000000000000000000000000002 00000064 00000000 00000000 00000003 eth0
${zero} 00 ${zero} 00 20010db8abcd0000000000000000000a 00000001 00000000 00000000 00000003 eth1`;
	expect(
		containerGateways((path) => {
			if (path !== "/proc/net/ipv6_route") throw new Error("No IPv4 table");
			return table;
		}),
	).toEqual(["fe80::1", "2001:db8:abcd::a"]);
});

it("grants no trust for missing, non-default, down, rejected or on-link routes", () => {
	const table = `eth0 000015AC 010015AC 0003 0 0 0 0000FFFF 0 0 0
eth0 00000000 010015AC 0002 0 0 0 00000000 0 0 0
eth0 00000000 010015AC 0203 0 0 0 00000000 0 0 0
eth0 00000000 00000000 0001 0 0 0 00000000 0 0 0`;
	expect(containerGateways(() => table)).toEqual([]);
	expect(
		containerGateways(() => {
			throw new Error("No procfs");
		}),
	).toEqual([]);
});

it("ignores truncated and malformed route rows", () => {
	const table = `unrecognised table
eth0 00000000 010015AC 0003
eth0 00000000 010015AG 0003 0 0 0 00000000 0 0 0
eth0 00000000 010015AC 000Z 0 0 0 00000000 0 0 0
${zero} 00 ${zero} 00 fe80000000000000000000000000000g 00000064 00000000 00000000 00000003 eth0`;
	expect(containerGateways(() => table)).toEqual([]);
});

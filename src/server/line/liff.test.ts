import { expect, it } from "vitest";
import { storedLineSchema } from "../domain/settings.ts";
import { PendingLinks } from "./liff.ts";

const app = { loginChannelId: "456", liffId: "456-Abcd1234" };
const current = storedLineSchema.parse({ enabled: true, liff: { ...app, enabled: true } });
const account = (n: number) => ({ ...app, sub: `U${n.toString(16).padStart(32, "0")}` });

it("replaces the same account’s offer with a fresh ID, tag, name and ten minutes", () => {
	const links = new PendingLinks();
	const first = links.add(account(1), 0);
	expect.assert(first);
	const original = links.get(first, current, 0);
	expect.assert(original);
	const next = links.add({ ...account(1), name: "Example Fern" }, 1);
	expect.assert(next);
	expect(next).not.toBe(first);
	expect(links.get(first, current, 1)).toBeUndefined();
	expect(links.take(first)).toBeUndefined();
	const replacement = links.get(next, current, 600000);
	expect(replacement).toMatchObject({ ...account(1), name: "Example Fern", expires: 600001 });
	expect(replacement?.tag).not.toBe(original.tag);
	expect(links.take(next)).toEqual(replacement);
	expect(links.take(next)).toBeUndefined();
});

it("keeps the same subject separate across login channels and LIFF apps", () => {
	const links = new PendingLinks();
	const original = links.add(account(1), 0);
	expect.assert(original);
	links.add({ ...account(1), loginChannelId: "789" }, 1);
	links.add({ ...account(1), liffId: "456-1234Abcd" }, 1);
	expect(links.get(original, current, 1)).toMatchObject(account(1));
});

it("allows replacement at 100 accounts and admits a 101st only when a slot expires", () => {
	const links = new PendingLinks();
	const first = links.add(account(1), 0);
	expect.assert(first);
	for (let n = 2; n <= 100; n++) expect(links.add(account(n), 0)).not.toBeNull();
	expect(links.add(account(101), 0)).toBeNull();
	const next = links.add(account(1), 1);
	expect.assert(next);
	expect(links.take(first)).toBeUndefined();
	expect(links.add(account(101), 599999)).toBeNull();
	expect(links.add(account(101), 600000)).not.toBeNull();
	expect(links.get(next, current, 600000)).toMatchObject(account(1));
});

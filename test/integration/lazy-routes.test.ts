import { expect, it, vi } from "vitest";
import { createCard } from "../../src/server/domain/cards.ts";
import { signedInApp } from "../helpers/http.ts";
import { renderTestCard } from "../helpers/images.ts";
import { createTestRuntime } from "../helpers/runtime.ts";

// Observe first evaluation without replacing the implementation of either dependency.
const loaded = vi.hoisted(() => new Set<string>());
vi.mock("../../src/server/print/sheet.ts", async (original) => {
	loaded.add("PDF");
	return original();
});
vi.mock("../../src/server/mcp/server.ts", async (original) => {
	loaded.add("MCP");
	return original();
});

it("loads the PDF renderer and MCP server only on their first requests to a fresh app", async () => {
	const runtime = await createTestRuntime();
	try {
		const client = await signedInApp(runtime);
		expect([...loaded]).toEqual([]);
		const card = await createCard(runtime.ctx, { front: await renderTestCard() });
		const sheet = await client.request(`/api/print/scan-sheet.pdf?cards=${card.id}`);
		expect(sheet.status).toBe(200);
		expect(
			Buffer.from(await sheet.arrayBuffer())
				.subarray(0, 5)
				.toString(),
		).toBe("%PDF-");
		expect([...loaded]).toEqual(["PDF"]);
		const mcp = await client.request("/api/mcp", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Accept: "application/json, text/event-stream",
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name: "list_tags", arguments: {} },
			}),
		});
		expect(mcp.status).toBe(200);
		expect(await mcp.json()).toMatchObject({
			id: 1,
			result: { content: [{ type: "text", text: expect.stringContaining('"items":') }] },
		});
		expect([...loaded]).toEqual(["PDF", "MCP"]);
	} finally {
		await runtime.dispose();
	}
});

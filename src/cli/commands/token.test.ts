import { expect, it } from "vitest";
import { cliStorage, runCli } from "../../../test/helpers/cli.ts";
import { createTestRuntime } from "../../../test/helpers/runtime.ts";
import { createApiToken, findApiToken, listApiTokens } from "../../server/auth/tokens.ts";
import { tokenCommands } from "./token.ts";

it("rejects ambiguous token names, prefers an exact ID and lists used and revoked dates", async ({
	onTestFinished,
}) => {
	const runtime = await createTestRuntime();
	onTestFinished(() => runtime.dispose());
	const {
		ctx: { db },
		dataDir,
	} = runtime;
	const env = cliStorage(dataDir);
	const created = "2026-02-01T00:00:00.000Z";
	const used = "2026-02-02T00:00:00.000Z";
	const create = (name: string) => createApiToken(db, created, { name, scope: "read" });
	const first = await create("desk");
	const second = await create("desk");
	await findApiToken(db, used, first.token);
	await runCli(tokenCommands, dataDir, ["token", "revoke", "desk"], env, {
		code: "bad_request",
		message: "Multiple tokens have this name. Use the ID from mynetwork token list.",
	});
	expect((await listApiTokens(db)).every((t) => !t.revokedAt)).toBe(true);
	// An ID still identifies its own row when two other tokens have that name.
	await create(first.view.id);
	await create(first.view.id);
	const unique = await create("tablet");
	for (const [key, view] of [
		[first.view.id, first.view],
		["tablet", unique.view],
	] as const) {
		const { stdout } = await runCli(tokenCommands, dataDir, ["token", "revoke", key], env);
		const saved = (await listApiTokens(db)).find((t) => t.id === view.id);
		expect(saved?.revokedAt).toBeTypeOf("string");
		expect(stdout).toEqual([`Revoked ${view.name} (${view.id}) at ${saved?.revokedAt}`]);
	}
	const tokens = await listApiTokens(db);
	expect(tokens.filter((t) => t.revokedAt)).toHaveLength(2);
	const revoked = tokens.find((t) => t.id === first.view.id)?.revokedAt;
	const { stdout } = await runCli(tokenCommands, dataDir, ["token", "list"], env);
	expect(stdout).toContain(`${first.view.id}\tdesk\tread\t${created}\t${used}\t${revoked}`);
	expect(stdout).toContain(`${second.view.id}\tdesk\tread\t${created}\tnever\tno`);
});

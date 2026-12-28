import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { access, mkdir, stat, statfs } from "node:fs/promises";
import { promisify } from "node:util";
import type { Command } from "commander";
import { type BlobStore, sha256Hex } from "../../server/blobs/store.ts";
import { createRuntime } from "../../server/bootstrap.ts";
import type { AppContext } from "../../server/context.ts";
import { SEARCH_KEY_VERSION } from "../../server/db/search-fold.ts";
import { schemaVersion } from "../../server/domain/backup.ts";
import { searchKeysCurrent } from "../../server/domain/search-keys.ts";
import { resolveLlmSettings } from "../../server/domain/settings.ts";
import { checkModels } from "../../server/face/models.ts";
import { AppError } from "../../shared/errors.ts";
import { config, dataOption, type Installation, out, warn } from "../common.ts";
import { lockState } from "../lock.ts";

type Options = Installation & { json?: boolean; checkAi?: boolean };
type Check = { name: string; status: "ok" | "warn" | "fail"; hint: string };
const ok = (hint: string) => ({ status: "ok", hint }) as const;
const warning = (hint: string) => ({ status: "warn", hint }) as const;
const failure = (error: unknown) =>
	({ status: "fail", hint: error instanceof Error ? error.message : String(error) }) as const;

async function probeBlobs(store: BlobStore) {
	const bytes = randomBytes(32);
	const key = sha256Hex(bytes);
	await store.put(key, bytes, "application/octet-stream");
	try {
		if (!(await store.get(key)).equals(bytes))
			throw new AppError("internal", "Probe content differs from what was written");
	} finally {
		await store.delete(key);
	}
	if (await store.exists(key)) throw new AppError("internal", "Probe was not deleted");
	return ok(`${store.kind} write, read and delete succeeded`);
}

async function ai(ctx: AppContext, probe: boolean) {
	const settings = await resolveLlmSettings(ctx);
	if (!settings) return warning("Choose an AI provider in Settings to enable card reading");
	const { meteredLLM } = await import("../../server/domain/ai-usage.ts");
	const llm = meteredLLM(ctx, "probe", { ...settings, timeoutMs: 30_000, maxRetries: 0 });
	const label = `${llm.provider} (${llm.model})`;
	if (!probe) return ok(`${label} configured`);
	warn(`The AI probe makes one billed call to ${label}.`);
	await llm.probe();
	return ok(`${label} answered the probe`);
}

async function fonts() {
	// Fontconfig supplies the installed CJK families to the card renderer on Linux.
	const families = await promisify(execFile)("fc-list", ["--format=%{family}\\n"]).then(
		(r) => r.stdout,
		() => "",
	);
	const match = families.match(/Noto (?:Sans|Serif) CJK[^,\n]*/i);
	if (match) return ok(match[0]);
	const path = "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc";
	return access(path, constants.R_OK).then(
		() => ok(path),
		() => warning("Noto CJK not found. Install fonts-noto-cjk for printing."),
	);
}

async function diagnose(options: Options) {
	const checks: Check[] = [];
	async function check(name: string, run: () => Promise<Omit<Check, "name">>) {
		try {
			checks.push({ name, ...(await run()) });
		} catch (error) {
			checks.push({ name, ...failure(error) });
		}
	}
	// package.json engines: >=22.18, the first 22.x that runs TypeScript without a flag.
	const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
	checks.push({
		name: "node",
		...(major > 22 || (major === 22 && minor >= 18)
			? ok(process.version)
			: failure("Use Node 22.18 or newer")),
	});
	let installation: ReturnType<typeof config>;
	try {
		installation = config(options);
		checks.push({ name: "configuration", ...ok(installation.backend) });
	} catch (error) {
		checks.push({ name: "configuration", ...failure(error) });
		return checks;
	}
	const { dataDir, modelDir, faceModels, publicUrl, backend } = installation;
	const { trustedProxies, trustedProxiesSource } = installation;
	checks.push({
		name: "trusted proxies",
		...ok(`${trustedProxies.join(", ") || "none"} (${trustedProxiesSource})`),
	});
	await check("data directory", async () => {
		let info: Stats;
		let created = false;
		try {
			info = await stat(dataDir);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			created = (await mkdir(dataDir, { recursive: true, mode: 0o700 })) !== undefined;
			info = await stat(dataDir);
		}
		if (!info.isDirectory()) return failure(`${dataDir} is not a directory`);
		await access(dataDir, constants.W_OK | constants.X_OK);
		return ok(created ? `${dataDir} created, writable` : `${dataDir} is writable`);
	});
	await check("free space", async () => {
		const { bavail, bsize } = await statfs(dataDir);
		const gib = (bavail * bsize) / 1024 ** 3;
		return gib < 1
			? warning(`${gib.toFixed(2)} GiB free. Free up disk space.`)
			: ok(`${gib.toFixed(2)} GiB free`);
	});
	try {
		const runtime = await createRuntime(installation, { inspectSearchKeys: true });
		try {
			// createRuntime runs all pending migrations and refuses a failed migration.
			const { ctx } = runtime;
			checks.push({
				name: "database",
				...ok(`${ctx.databaseLocation}, migrations current through ${schemaVersion(ctx.dialect)}`),
			});
			await check("search keys", async () =>
				(await searchKeysCurrent(ctx.db))
					? ok(`current (version ${SEARCH_KEY_VERSION})`)
					: warning("will be rebuilt at next start"),
			);
			await check("blob store", () => probeBlobs(ctx.blobs));
			await check("AI", () => ai(ctx, !!options.checkAi));
		} finally {
			await runtime.close();
		}
	} catch (error) {
		checks.push({ name: "database", ...failure(error) });
	}
	await check("face models", async () => {
		if (faceModels === "off") return ok("off");
		const { missing, damaged } = await checkModels(modelDir);
		if (damaged.length)
			return failure(`Damaged models in ${modelDir}. Run mynetwork models fetch.`);
		if (missing.length)
			return warning(`${faceModels} mode, ${missing.length} missing. Run mynetwork models fetch.`);
		return ok(`${faceModels} mode, SHA-256 verified in ${modelDir}`);
	});
	await check("printing fonts", fonts);
	checks.push({
		name: "public URL",
		...(publicUrl ? ok(publicUrl) : warning("Set MYNETWORK_PUBLIC_URL for external links")),
	});
	await check("lock", async () => {
		if (backend !== "local") return ok("Supabase does not use a local lock");
		const lock = lockState(dataDir);
		if (!lock) return ok("unlocked");
		return lock.live
			? ok(`held by PID ${lock.pid}`)
			: warning(`Stale PID ${lock.pid}. The next server start will replace it.`);
	});
	return checks;
}

export function doctorCommand(program: Command) {
	program
		.command("doctor")
		.description("check this installation and report problems")
		.addOption(dataOption())
		.option("--json", "print checks as a JSON array")
		.option("--check-ai", "make one billed AI probe if configured")
		.action(async (options: Options) => {
			const checks = await diagnose(options);
			if (options.json) out(JSON.stringify(checks));
			else
				for (const { name, status, hint } of checks)
					out(`${status}  ${name}  ${hint.replaceAll(/\s*\n\s*/g, " ")}`);
			const failed = checks.filter((c) => c.status === "fail");
			if (failed.length)
				throw new AppError("internal", `Checks failed: ${failed.map((c) => c.name).join(", ")}`);
		});
}

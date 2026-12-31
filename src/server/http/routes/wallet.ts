import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { opendir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Context, Hono } from "hono";
import { z } from "zod";
import { AppError, badRequest } from "../../../shared/errors.ts";
import { checkCancelled } from "../../backup/format.ts";
import type { AppContext } from "../../context.ts";
import {
	applyWallet,
	checkWalletRequest,
	statusPage,
	type WalletStatus,
	walletStatus,
} from "../../import/wallet/apply.ts";
import { WALLET } from "../../import/wallet/limits.ts";
import type { Choices } from "../../import/wallet/map.ts";
import { previewWallet, walletPage } from "../../import/wallet/preview.ts";
import { reserveWork } from "../../jobs/maintenance.ts";
import { type AppEnv, rejectCrossSite } from "../auth.ts";
import { allowSilentWork } from "../socket.ts";
import { MultipartError, stageUpload } from "../upload.ts";

const prefix = ".my-network-wallet-";
async function cleanup(dataDir: string) {
	for await (const entry of await opendir(dataDir)) {
		if (
			entry.isDirectory() &&
			entry.name.startsWith(prefix) &&
			/^[a-zA-Z0-9]{6}$/.test(entry.name.slice(prefix.length))
		)
			await rm(join(dataDir, entry.name), { recursive: true, force: true });
	}
}

async function upload(ctx: AppContext, request: Request, choices: Choices, signal: AbortSignal) {
	const limit = Math.min(WALLET.upload, ctx.config.maxRestoreBytes);
	const file = await stageUpload(request, signal, limit, {
		field: "file",
		prefix: join(ctx.config.dataDir, prefix),
	}).catch((error) => {
		if (error instanceof MultipartError)
			throw badRequest(error.message, { reason: `wallet_form_${error.issue}`, ...error.facts });
		if (error instanceof AppError) {
			const reason = error.code === "payload_too_large" ? "wallet_upload_size" : "wallet_multipart";
			throw new AppError(error.code, error.message, { details: { reason, ...error.details } });
		}
		throw error;
	});
	try {
		const hash = createHash("sha256");
		for await (const bytes of createReadStream(file.path, { signal })) hash.update(bytes);
		const report = await previewWallet(ctx, file.path, file.filename ?? "", choices, signal);
		return {
			token: randomBytes(24).toString("base64url"),
			digest: hash.digest("hex"),
			status: walletStatus(report.rows.length),
			report,
			async dispose() {
				report.close();
				await file.dispose();
			},
		};
	} catch (error) {
		await file.dispose();
		throw error;
	}
}

type Upload = Awaited<ReturnType<typeof upload>>;
function requireRun(status: WalletStatus, run: number) {
	if (status.run !== run)
		throw new AppError("conflict", "Import results have changed", {
			details: { reason: "wallet_run" },
		});
}

function unsavedRows(status: WalletStatus, run: number) {
	requireRun(status, run);
	if (status.state === "running" || status.state === "cancelling")
		throw new AppError("conflict", "An import is in progress", {
			details: { reason: "wallet_applying" },
		});
	return new Set(status.failed.filter((row) => row.step === "unsaved").map((row) => row.position));
}

function requestedRun(c: Context<AppEnv>) {
	return parameter(
		z.tuple([
			z
				.string()
				.regex(/^[1-9]\d*$/)
				.pipe(z.coerce.number<string>().int()),
		]),
		c.req.queries("run"),
		"wallet_cursor",
	)[0];
}

async function previewResponse(
	ctx: AppContext,
	c: Context<AppEnv>,
	{ token, digest, report }: Upload,
) {
	const page = await walletPage(ctx.db, report);
	return c.json({ token, digest, ...report, ...page });
}

function staging(ctx: AppContext) {
	const shutdown = new AbortController();
	const ready = cleanup(ctx.config.dataDir);
	void ready.catch((error) => ctx.log.error("Could not clear staged previews", { error }));
	let running: { stop: AbortController; task: Promise<void> } | undefined;
	let active: Promise<unknown> | undefined;
	let held: Upload | undefined;
	let expires = 0;
	let timer: NodeJS.Timeout | undefined;
	const readers = new Set<Promise<unknown>>();
	const closing = new Set<Promise<void>>();
	function discard() {
		clearTimeout(timer);
		const previous = held;
		held = undefined;
		if (!previous) return;
		const task = Promise.allSettled([...readers])
			.then(() => previous.dispose())
			.catch((error) => ctx.log.error("Could not remove staged preview", { error }));
		closing.add(task);
		void task.then(() => closing.delete(task));
		return task;
	}
	function touch() {
		clearTimeout(timer);
		expires = ctx.now().getTime() + WALLET.lifetime;
		if (!running) timer = setTimeout(discard, WALLET.lifetime).unref();
	}
	ctx.onClose(async () => {
		shutdown.abort();
		await Promise.allSettled([ready, active, running?.task]);
		await discard();
		await Promise.allSettled(closing);
	});
	function current() {
		if (held && !running && ctx.now().getTime() >= expires) void discard();
		return held;
	}
	function get(c: Context<AppEnv>) {
		const file = current();
		if (!file || file.token !== c.req.param("token") || file.digest !== c.req.query("digest"))
			throw new AppError("not_found", "Preview not found or expired", {
				details: { reason: "wallet_missing" },
			});
		touch();
		return file;
	}
	async function replace(c: Context<AppEnv>, choices: Choices, signal: AbortSignal) {
		await ready;
		const next = await upload(ctx, c.req.raw, choices, signal);
		let response: Response;
		try {
			response = await previewResponse(ctx, c, next);
			checkCancelled(signal);
		} catch (error) {
			await next.dispose();
			throw error;
		}
		// Commit synchronously after validation, lookups and serialization.
		// A detached reader owns its bytes until discard finishes.
		const previous = discard();
		held = next;
		touch();
		if (!readers.size) await previous;
		return response;
	}
	function requireIdle() {
		if (running)
			throw new AppError("conflict", "An import is in progress", {
				details: { reason: "wallet_applying" },
			});
	}
	// A client can start the next batch as soon as it sees "done". Keep
	// reporting progress until the reservation has actually been released.
	function status(file: Upload): WalletStatus {
		if (!running) return file.status;
		return { ...file.status, state: running.stop.signal.aborted ? "cancelling" : "running" };
	}
	return {
		rows(c: Context<AppEnv>) {
			const file = get(c);
			return { report: file.report, status: status(file) };
		},
		status(c: Context<AppEnv>) {
			return status(get(c));
		},
		preview(c: Context<AppEnv>) {
			const file = current();
			if (!file) return c.json(null);
			touch();
			return previewResponse(ctx, c, file);
		},
		async start(c: Context<AppEnv>, input: unknown) {
			const release = await reserveWork(ctx.db, "wallet");
			try {
				const file = get(c);
				requireIdle();
				if (active || shutdown.signal.aborted)
					throw new AppError("conflict", "Preview is being replaced or closed", {
						details: { reason: "wallet_busy", limit: 1 },
					});
				const request = checkWalletRequest(file.report, input);
				if (request.retryRun === undefined) {
					// Older clients can start a new preview once, never replace a report.
					requireRun(file.status, request.expectedRun ?? 0);
				} else {
					const eligible = unsavedRows(file.status, request.retryRun);
					if (
						request.rest !== "skip" ||
						[...request.decisions.keys()].some((p) => !eligible.has(p))
					)
						throw badRequest("Choose only unsaved rows", { reason: "wallet_retry" });
				}
				const stop = new AbortController();
				const signal = AbortSignal.any([stop.signal, shutdown.signal]);
				// Keep progress and counts in the same object for the whole run.
				file.status = walletStatus(file.report.rows.length, "running", file.status.run + 1);
				clearTimeout(timer);
				const task = applyWallet(
					ctx,
					file.report,
					request,
					c.get("principal").actor,
					signal,
					file.status,
				)
					.finally(release)
					.catch((error: unknown) => ctx.log.error("Could not finish wallet import", { error }))
					.finally(() => {
						running = undefined;
						touch();
					});
				running = { stop, task };
				return statusPage(status(file));
			} catch (error) {
				await release();
				throw error;
			}
		},
		stop(c: Context<AppEnv>) {
			const file = get(c);
			if (running && file.status.state === "running") running.stop.abort();
			return statusPage(status(file));
		},
		async create(c: Context<AppEnv>, choices: Choices) {
			requireIdle();
			if (active || closing.size)
				throw new AppError("conflict", "Another preview is in progress", {
					details: { reason: "wallet_busy", limit: 1 },
				});
			const signal = AbortSignal.any([c.req.raw.signal, shutdown.signal]);
			const task = replace(c, choices, signal);
			active = task;
			try {
				return await task;
			} catch (error) {
				if (signal.aborted) throw badRequest("Preview cancelled", { reason: "wallet_cancelled" });
				throw error;
			} finally {
				active = undefined;
			}
		},
		async picture(c: Context<AppEnv>) {
			const file = get(c);
			if (readers.size >= WALLET.readers)
				throw new AppError("rate_limited", "Too many concurrent pictures", {
					details: { reason: "wallet_readers", limit: WALLET.readers },
				});
			const position = parameter(
				z.coerce.number().int().positive(),
				c.req.param("position"),
				"wallet_position",
				{ min: 1 },
			);
			const signal = AbortSignal.any([c.req.raw.signal, shutdown.signal]);
			const task = file.report.picture(position, signal);
			readers.add(task);
			try {
				return await task;
			} catch (error) {
				if (signal.aborted) throw badRequest("Preview cancelled", { reason: "wallet_cancelled" });
				throw error;
			} finally {
				readers.delete(task);
			}
		},
		cancel(c: Context<AppEnv>) {
			get(c);
			requireIdle();
			return discard();
		},
	};
}

function parameter<T>(
	schema: z.ZodType<T>,
	input: unknown,
	reason: string,
	bounds: Record<string, number> = {},
) {
	const result = schema.safeParse(input);
	if (!result.success) throw badRequest("Invalid preview parameter", { reason, ...bounds });
	return result.data;
}

const stores = new WeakMap<AppContext, ReturnType<typeof staging>>();
export function registerWalletRoutes(app: Hono<AppEnv>, ctx: AppContext) {
	const store = stores.get(ctx) ?? staging(ctx);
	stores.set(ctx, store);
	app.get("/api/import/wallet/preview", rejectCrossSite, store.preview);
	app.post("/api/import/wallet/preview", async (c) => {
		allowSilentWork(c);
		const query = parameter(
			z.object({
				useCreationDate: z.enum(["0", "1"]).optional(),
				allCategories: z.enum(["0", "1"]).optional(),
				longNotes: z.enum(["omitBackground", "skip"]).optional(),
			}),
			c.req.query(),
			"wallet_options",
		);
		return store.create(c, {
			useCreationDate: query.useCreationDate === "1",
			categories: query.allCategories === "1" ? "all" : new Set(c.req.queries("category")),
			longNotes: query.longNotes,
		});
	});
	app.get("/api/import/wallet/:token/rows", rejectCrossSite, async (c) => {
		const { report, status } = store.rows(c);
		const offset = parameter(
			z.coerce.number().int().min(0).max(report.rows.length),
			c.req.query("cursor") ?? "0",
			"wallet_cursor",
			{ limit: report.rows.length, min: 0 },
		);
		const only = parameter(
			z.tuple([z.enum(["undecided", "unsaved"])]).optional(),
			c.req.queries("only"),
			"wallet_cursor",
		);
		const filter = only?.[0] === "unsaved" ? unsavedRows(status, requestedRun(c)) : only?.[0];
		const page = await walletPage(ctx.db, report, offset, WALLET.page, filter);
		if (only?.[0] === "unsaved") requireRun(store.status(c), status.run);
		return c.json(page);
	});
	app.get("/api/import/wallet/:token/rows/:position/picture", rejectCrossSite, async (c) => {
		const picture = await store.picture(c);
		return c.body(new Uint8Array(picture.bytes), 200, { "Content-Type": picture.mime });
	});
	app.post("/api/import/wallet/:token/apply", async (c) => {
		const input: unknown = await c.req.json().catch(() => null);
		return c.json(await store.start(c, input), 202);
	});
	app.get("/api/import/wallet/:token/apply", rejectCrossSite, (c) => {
		const status = store.status(c);
		const cursor = c.req.queries("cursor");
		if (!cursor && !c.req.queries("run")) return c.json(statusPage(status));
		requireRun(status, requestedRun(c));
		const [offset] = parameter(
			z.tuple([
				z.string().regex(/^\d+$/).pipe(z.coerce.number<string>().int().max(status.failed.length)),
			]),
			cursor,
			"wallet_cursor",
		);
		return c.json(statusPage(status, offset));
	});
	app.delete("/api/import/wallet/:token/apply", (c) => c.json(store.stop(c)));
	app.delete("/api/import/wallet/:token", async (c) => {
		await store.cancel(c);
		return c.body(null, 204);
	});
}

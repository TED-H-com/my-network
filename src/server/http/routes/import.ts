import type { Context, Hono } from "hono";
import {
	importApplyRequestSchema,
	importLinksSchema,
	importPreviewRequestSchema,
	importPreviewSchema,
	importReportSchema,
	jsonTextSchema,
} from "../../../shared/api.ts";
import { AppError, badRequest } from "../../../shared/errors.ts";
import type { AppContext } from "../../context.ts";
import { applyImport, previewImport, refreshImportLinks } from "../../domain/import.ts";
import type { AppEnv } from "../auth.ts";
import { allowSilentWork } from "../socket.ts";

async function upload(c: Context<AppEnv>) {
	if (!/^multipart\/form-data(?:\s*;|$)/i.test(c.req.header("content-type") ?? "")) {
		throw new AppError("unsupported_media", "Send the contact file as multipart/form-data");
	}
	try {
		return await c.req.parseBody({ all: true });
	} catch {
		throw badRequest("Invalid multipart form");
	}
}

function readDecisions(value: unknown): unknown {
	if (typeof value !== "string") throw badRequest("Send decisions as JSON");
	try {
		return JSON.parse(value);
	} catch {
		throw badRequest("Invalid JSON in decisions");
	}
}

export function registerImportRoutes(app: Hono<AppEnv>, ctx: AppContext) {
	app.post("/api/import/preview", async (c) => {
		const { file, encoding } = importPreviewRequestSchema.parse(await upload(c));
		const preview = await previewImport(ctx, new Uint8Array(await file.arrayBuffer()), {
			encoding,
		});
		return c.json(importPreviewSchema.parse(preview));
	});
	app.post("/api/import/report", async (c) => {
		const links = importLinksSchema.parse(jsonTextSchema.parse(await c.req.text()));
		return c.json(await refreshImportLinks(ctx.db, links));
	});
	app.post("/api/import/apply", async (c) => {
		allowSilentWork(c);
		const form = await upload(c);
		const { file, ...options } = importApplyRequestSchema.parse({
			...form,
			decisions: readDecisions(form.decisions),
		});
		const report = await applyImport(
			ctx,
			new Uint8Array(await file.arrayBuffer()),
			{ ...options, signal: c.req.raw.signal },
			c.get("principal").actor,
		);
		return c.json(importReportSchema.parse(report));
	});
}

import type { Hono } from "hono";
import {
	calendarFeedCreatedSchema,
	calendarFeedStatusSchema,
	exportBodySchema,
	exportQuerySchema,
	googleCsvBodySchema,
	googleCsvQuerySchema,
	identityVCardQuerySchema,
	personVCardQuerySchema,
	vCardExportBodySchema,
	vCardExportQuerySchema,
} from "../../../shared/api.ts";
import { AppError } from "../../../shared/errors.ts";
import { localDate } from "../../../shared/ids.ts";
import type { AppContext } from "../../context.ts";
import {
	calendarFeed,
	countSelectedContacts,
	createCalendarFeed,
	exportContacts,
	exportPersonVCard,
	hasCalendarFeed,
	revokeCalendarFeed,
} from "../../domain/exports.ts";
import { exportSelection, identityParams, requireId } from "../../entity-ids.ts";
import {
	type AppEnv,
	buildProxyList,
	isHttps,
	ownerOnly,
	rejectCrossSite,
	requestOrigin,
} from "../auth.ts";
import { jsonBody } from "./cards.ts";

const types = {
	vcf: "text/vcard; charset=utf-8",
	csv: "text/csv; charset=utf-8",
	json: "application/json",
	pdf: "application/pdf",
};

export function attachment(ctx: AppContext, ext: keyof typeof types) {
	const date = localDate(ctx.config.timeZone, ctx.now()).replaceAll("-", "");
	return {
		"Content-Type": types[ext],
		"Content-Disposition": `attachment; filename="my-network-${date}.${ext}"`,
		"Cache-Control": "no-store",
	};
}

async function download(ctx: AppContext, request: Parameters<typeof exportContacts>[1]) {
	const listed = request.query.ids && new Set(request.query.ids).size;
	request.query = exportSelection(request.query);
	const headers = new Headers(
		attachment(ctx, request.format === "google" ? "csv" : request.format),
	);
	let expected: number | undefined;
	if (listed !== undefined) {
		expected = await countSelectedContacts(ctx, request.query);
		headers.set("X-Export-Left-Out", String(listed - expected));
	}
	const tally = { people: 0 };
	const chunks = exportContacts(ctx, request, tally);
	async function next() {
		const part = await chunks.next();
		// A concurrent edit can change a later batch after the count went out.
		if (part.done && expected !== undefined && tally.people !== expected) {
			throw new AppError("conflict", "Selection changed during export");
		}
		return part;
	}
	// Resolve selection errors before sending headers, then follow backpressure.
	const first = await next();
	const encoder = new TextEncoder();
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			if (first.done) controller.close();
			else controller.enqueue(encoder.encode(first.value));
		},
		async pull(controller) {
			const part = await next();
			if (part.done) controller.close();
			else controller.enqueue(encoder.encode(part.value));
		},
		async cancel() {
			await chunks.return();
		},
	});
	return new Response(stream, { headers });
}

export function registerExportRoutes(app: Hono<AppEnv>, ctx: AppContext) {
	app.get("/api/export/contacts.vcf", rejectCrossSite, (c) =>
		download(ctx, { format: "vcf", query: vCardExportQuerySchema.parse(c.req.query()) }),
	);
	app.get("/api/export/contacts.csv", rejectCrossSite, (c) =>
		download(ctx, { format: "csv", query: exportQuerySchema.parse(c.req.query()) }),
	);
	app.get("/api/export/google.csv", rejectCrossSite, (c) =>
		download(ctx, { format: "google", query: googleCsvQuerySchema.parse(c.req.query()) }),
	);
	app.get("/api/export/contacts.json", rejectCrossSite, (c) =>
		download(ctx, { format: "json", query: exportQuerySchema.parse(c.req.query()) }),
	);

	app.post("/api/export/contacts.vcf", async (c) =>
		download(ctx, { format: "vcf", query: vCardExportBodySchema.parse(await jsonBody(c)) }),
	);
	app.post("/api/export/contacts.csv", async (c) =>
		download(ctx, { format: "csv", query: exportBodySchema.parse(await jsonBody(c)) }),
	);
	app.post("/api/export/google.csv", async (c) =>
		download(ctx, { format: "google", query: googleCsvBodySchema.parse(await jsonBody(c)) }),
	);
	app.post("/api/export/contacts.json", async (c) =>
		download(ctx, { format: "json", query: exportBodySchema.parse(await jsonBody(c)) }),
	);

	app.get("/api/people/:id/contact.vcf", rejectCrossSite, async (c) => {
		const query = personVCardQuerySchema.parse(c.req.query());
		return c.body(
			await exportPersonVCard(ctx, requireId(c.req.param("id"), "Person"), query),
			200,
			attachment(ctx, "vcf"),
		);
	});
	app.get("/api/people/:id/identities/:identityId/contact.vcf", rejectCrossSite, async (c) => {
		const query = identityVCardQuerySchema.parse(c.req.query());
		const { id, identityId } = identityParams(c.req.param());
		return c.body(await exportPersonVCard(ctx, id, query, identityId), 200, attachment(ctx, "vcf"));
	});

	const trusted = buildProxyList(ctx.config.trustedProxies);
	const settings = "/api/settings/calendar-feed";
	app.get(settings, ownerOnly, async (c) => {
		c.header("Cache-Control", "no-store");
		return c.json(calendarFeedStatusSchema.parse({ enabled: await hasCalendarFeed(ctx) }));
	});
	app.post(settings, ownerOnly, async (c) => {
		c.header("Cache-Control", "no-store");
		const origin = new URL(c.req.url);
		// Cookie security can accept a stricter scheme from anyone. A published link cannot.
		if (requestOrigin(c, trusted).viaTrustedProxy && isHttps(c, ctx)) origin.protocol = "https:";
		const url = await createCalendarFeed(ctx, origin.origin);
		return c.json(calendarFeedCreatedSchema.parse({ url }), 201);
	});
	app.delete(settings, ownerOnly, async (c) => {
		await revokeCalendarFeed(ctx);
		return c.body(null, 204);
	});

	app.get("/api/calendar/:file", rejectCrossSite, async (c) => {
		c.header("Cache-Control", "no-store");
		const token = /^([a-zA-Z0-9_-]{43})\.ics$/.exec(c.req.param("file"))?.[1];
		if (!token) throw new AppError("not_found", "No such API route");
		return c.body(await calendarFeed(ctx, token), 200, {
			"Content-Type": "text/calendar; charset=utf-8",
		});
	});
}

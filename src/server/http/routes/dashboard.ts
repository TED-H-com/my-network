import type { Hono } from "hono";
import { dashboardSchema, storageInfoSchema } from "../../../shared/api.ts";
import type { AppContext } from "../../context.ts";
import { getDashboard, getStorageInfo } from "../../domain/dashboard.ts";
import { type AppEnv, rejectCrossSite } from "../auth.ts";

export function registerDashboardRoutes(app: Hono<AppEnv>, ctx: AppContext): void {
	app.get("/api/dashboard", rejectCrossSite, async (c) =>
		c.json(dashboardSchema.parse(await getDashboard(ctx))),
	);
	app.get("/api/settings/storage", rejectCrossSite, async (c) =>
		c.json(storageInfoSchema.parse(await getStorageInfo(ctx))),
	);
}

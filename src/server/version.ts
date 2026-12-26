import { readFileSync } from "node:fs";
import { join } from "node:path";
import { packageRoot } from "./config.ts";

let cached: string | undefined;

/** The package version, read once from `package.json` so there is a single place to bump it. */
export function appVersion(): string {
	if (cached === undefined) {
		const raw: unknown = JSON.parse(readFileSync(join(packageRoot(), "package.json"), "utf8"));
		const version =
			typeof raw === "object" && raw !== null && "version" in raw ? raw.version : undefined;
		cached = typeof version === "string" ? version : "0.0.0";
	}
	return cached;
}

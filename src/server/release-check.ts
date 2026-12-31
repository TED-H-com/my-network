import { z } from "zod";
import { type ReleaseCheck, releaseCheckSchema } from "../shared/api.ts";
import { AppError } from "../shared/errors.ts";
import { boundedBody } from "./bounded-body.ts";
import type { AppConfig } from "./config.ts";
import { compareVersions, parseVersion } from "./semver.ts";
import { appVersion } from "./version.ts";

const USER_AGENT = "release-check/1.0";
const repository = "TED-H-com/my-network";
const releaseSchema = z.object({
	tag_name: z
		.string()
		.regex(/^v(\d{1,6})\.(\d{1,6})\.(\d{1,6})(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/),
	published_at: z.iso.datetime({ offset: true }),
	draft: z.literal(false),
	prerelease: z.literal(false),
});

function unreadable(): never {
	throw new AppError("upstream_failed", "GitHub's answer could not be read.");
}

async function latestRelease(origin: string) {
	const signal = AbortSignal.timeout(10_000);
	try {
		const response = await fetch(`${origin}/repos/${repository}/releases/latest`, {
			headers: {
				Accept: "application/vnd.github+json",
				"X-GitHub-Api-Version": "2022-11-28",
				"User-Agent": USER_AGENT,
			},
			credentials: "omit",
			redirect: "error",
			signal,
		});
		const { status, headers } = response;
		if (status !== 200) {
			await response.body?.cancel().catch(() => {});
			if (status === 404) return null;
			if (status === 429 || (status === 403 && headers.get("x-ratelimit-remaining") === "0"))
				throw new AppError(
					"rate_limited",
					"GitHub refused the check for now (too many requests). Try again later.",
				);
			return unreadable();
		}
		const bytes = await boundedBody(response, 1024 * 1024, unreadable);
		return releaseSchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
	} catch (error) {
		if (error instanceof AppError) throw error;
		if (signal.aborted)
			throw new AppError("upstream_timeout", "The GitHub release check timed out.");
		// JSON and validation errors can include parts of the response.
		return unreadable();
	}
}

/** Explicit owner action only. Neither the web route nor the CLI needs a database here. */
export async function checkRelease(
	config: AppConfig,
	now = () => new Date(),
): Promise<ReleaseCheck> {
	const current = appVersion();
	const installed = parseVersion(current);
	const base = () => ({ current, checkedAt: now().toISOString() });
	if (!installed) return { ...base(), result: "unknown" };
	const release = await latestRelease(config.releasesTestOrigin ?? "https://api.github.com");
	if (!release) return { ...base(), result: "none" };
	const tag = release.tag_name;
	const version = tag.slice(1);
	const published = parseVersion(version);
	if (!published) return unreadable();
	const order = compareVersions(installed, published);
	return releaseCheckSchema.parse({
		...base(),
		result: order < 0 ? "newer" : order > 0 ? "ahead" : "same",
		latest: {
			tag,
			version,
			publishedAt: release.published_at,
			url: `https://github.com/${repository}/releases/tag/${tag}`,
		},
	});
}

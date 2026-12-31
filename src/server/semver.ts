// Keep numeric identifiers as strings. SemVer does not limit their precision.
const versionPattern =
	/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

export function parseVersion(version: string) {
	const parts = versionPattern.exec(version);
	if (!parts) return null;
	const pre = parts[4]?.split(".") ?? [];
	if (pre.some((id) => /^0\d+$/.test(id))) return null;
	return { core: parts.slice(1, 4), pre };
}

type Version = NonNullable<ReturnType<typeof parseVersion>>;

function compareParts(a: string[], b: string[]) {
	for (const [i, left] of a.entries()) {
		const right = b[i];
		if (right === undefined) return 1;
		if (left === right) continue;
		const numeric = /^\d+$/.test(left);
		if (numeric !== /^\d+$/.test(right)) return numeric ? -1 : 1;
		if (numeric && left.length !== right.length) return left.length - right.length;
		return left < right ? -1 : 1;
	}
	return a.length - b.length;
}

/** SemVer §11. A release outranks all pre-releases with the same core. */
export function compareVersions(a: Version, b: Version): number {
	const core = compareParts(a.core, b.core);
	if (core) return core;
	if (!a.pre.length || !b.pre.length) return b.pre.length - a.pre.length;
	return compareParts(a.pre, b.pre);
}

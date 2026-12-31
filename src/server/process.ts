import { readFileSync } from "node:fs";

/**
 * When the process started, in clock ticks since boot (Linux), or null where `/proc` is absent.
 * A container restarted after an unclean stop often gives the server the same PID as before, so
 * a PID alone cannot tell a stale lock from a live one.
 */
export function processStart(pid: number): string | null {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		// The command name (field 2) may hold spaces or parentheses; the fields after it do not.
		return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? null;
	} catch {
		return null;
	}
}

export function processAlive(pid: number, started: unknown) {
	try {
		process.kill(pid, 0);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ESRCH") return false;
		if (code !== "EPERM") throw error;
	}
	// The PID is in use, but by a process that started after the lock was written.
	const current = processStart(pid);
	if (typeof started === "string" && current !== null && current !== started) {
		return false;
	}
	return true;
}

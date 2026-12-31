/** Fixed phase names only. The end-to-end parent needs progress even at log level "silent". */
export function startupPhase(phase: string): void {
	if (process.env.MYNETWORK_TEST_STARTUP === "1") process.stderr.write(`[startup] ${phase}\n`);
}

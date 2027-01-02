import { spawn } from "node:child_process";
import { join } from "node:path";

export function launchService(runtime, dataDir) {
	const binary = process.platform === "win32" ? "node.exe" : "node";
	// A desktop installation is independent of any self-hosted installation.
	const env = Object.fromEntries(
		Object.entries(process.env).filter(
			([name]) => !/^(MYNETWORK_|NODE_|ELECTRON_|npm_)/i.test(name),
		),
	);
	const child = spawn(join(runtime, binary), [join(runtime, "service.mjs"), dataDir], {
		env,
		cwd: runtime,
		stdio: ["ignore", "ignore", "ignore", "ipc"],
		windowsHide: true,
	});
	const done = new Promise((resolve) => {
		child.once("exit", resolve);
		child.once("error", () => resolve(1));
	});
	const ready = new Promise((resolve, reject) => {
		child.once("error", reject);
		child.once("message", (message) => {
			const parsed = URL.parse(message.url);
			if (parsed?.protocol !== "http:" || parsed.hostname !== "127.0.0.1" || !parsed.port) {
				reject(new Error(message.error || "startup"));
				return;
			}
			resolve(message);
		});
		done.then(() => reject(new Error("startup")));
	});
	return {
		done,
		ready,
		close() {
			if (child.connected) child.disconnect();
			return done;
		},
	};
}

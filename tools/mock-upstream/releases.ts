import type { ServerResponse } from "node:http";

export interface ReleaseReply {
	tag?: string;
	date?: string | null;
	raw?: Buffer;
	draft?: boolean;
	prerelease?: boolean;
	status?: number;
	remaining?: number;
	delayMs?: number;
	bytes?: number;
	drop?: boolean;
}

export function sendRelease(
	response: ServerResponse,
	reply: ReleaseReply,
	sent: (status: number) => void,
) {
	const {
		status = 200,
		date = "2027-01-04T18:00:00Z",
		tag = "v0.2.0",
		draft = false,
		prerelease = false,
	} = reply;
	if (reply.drop) {
		response.destroy();
		return;
	}
	const json = JSON.stringify({
		tag_name: tag,
		published_at: date ?? undefined,
		draft,
		prerelease,
		html_url: "https://untrusted.example.org/notes",
	});
	const body = reply.raw ?? Buffer.from(json);
	const bytes = reply.bytes === undefined ? body : Buffer.alloc(reply.bytes, " ");
	if (bytes !== body) body.copy(bytes);
	if (reply.remaining !== undefined) response.setHeader("x-ratelimit-remaining", reply.remaining);
	if (status === 302) response.setHeader("location", "/repos/TED-H-com/my-network/releases/latest");
	response.writeHead(status, { "content-type": "application/json" });
	response.flushHeaders();
	const finish = () => {
		sent(status);
		response.end(bytes);
	};
	if (reply.delayMs) {
		const timer = setTimeout(finish, reply.delayMs);
		response.once("close", () => clearTimeout(timer));
	} else finish();
}

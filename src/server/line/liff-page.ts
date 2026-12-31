import { randomBytes } from "node:crypto";
import { type LiffKey, liffLoginUrl } from "../../shared/line.ts";
import type { AppContext } from "../context.ts";
import type { Preferences } from "../domain/settings.ts";
import { endpoints, liffHosts } from "./transport.ts";

const copy = {
	"zh-TW": {
		title: "我的人脈",
		starting: "正在開啟 LINE…",
		signing: "正在登入…",
		error: "無法用 LINE 登入。",
		retry: "再試一次",
		login: "前往一般登入頁面",
	},
	en: {
		title: "My Network",
		starting: "Opening LINE…",
		signing: "Signing in…",
		error: "Could not sign in with LINE.",
		retry: "Try again",
		login: "Go to regular sign-in",
	},
};

export function liffPage(
	ctx: AppContext,
	language: Preferences["language"],
	liffId: string,
	key: LiffKey,
	route: LiffKey,
) {
	const nonce = randomBytes(18).toString("base64");
	const hosts = liffHosts(ctx);
	const policy = [
		"default-src 'none'",
		`script-src ${hosts.script} 'nonce-${nonce}'`,
		`connect-src ${hosts.connect}`,
		`img-src ${hosts.images} data:`,
		`style-src 'nonce-${nonce}'`,
		"form-action 'self'",
		"base-uri 'none'",
		"frame-src 'none'",
		"worker-src 'none'",
		"object-src 'none'",
		"manifest-src 'none'",
		"media-src 'none'",
		"font-src 'none'",
		"frame-ancestors 'none'",
	].join("; ");
	const t = copy[language];
	// Resolve within the browser's mount, even when the proxy strips a prefix.
	const entry = route ? "." : "line";
	const retry = key ? `${entry}/${key}` : entry;
	// All interpolated values are fixed copy, server constants or validated IDs.
	const html = `<!doctype html>
<html lang="${language}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${t.title} · LINE</title>
<style nonce="${nonce}">
body {margin:0;display:grid;min-height:100dvh;place-items:center;font:1rem/1.6 system-ui,sans-serif;color:#17283b;background:#f5f8fa}
main {padding:1.5rem;text-align:center}
h1 {font-size:1.5rem}
a {display:block;padding:.75rem;color:#006756}
#regular {font-size:.9rem;color:#40566b}
</style>
</head>
<body>
<main>
<h1>${t.title}</h1>
<div role="status">
<p id="starting">${t.starting}</p>
<p id="signing" hidden>${t.signing}</p>
<div id="error" hidden><p>${t.error}</p><a href="${retry}" id="retry">${t.retry}</a></div>
</div>
<a id="regular" href="${liffLoginUrl(key)}">${t.login}</a>
<form hidden method="post" action="${entry}/session">
<input type="hidden" name="id_token">
<input type="hidden" name="key" value="${key}">
</form>
</main>
<script nonce="${nonce}">
let leaving = false;
document.getElementById("regular").addEventListener("click", () => { leaving = true; });
</script>
<script src="${endpoints(ctx).script}"></script>
<script nonce="${nonce}">
(async () => {
 const starting = document.getElementById("starting");
 const signing = document.getElementById("signing");
 try {
   if (leaving) return;
   const sdk = window.liff;
   await sdk.init({liffId:"${liffId}"});
   if (leaving) return;
   starting.hidden = true;
   signing.hidden = false;
   if (!sdk.isLoggedIn() && !sdk.isInClient()) {
     sdk.login({redirectUri:document.getElementById("retry").href});
     return;
   }
   const token = sdk.getIDToken();
   if (!token) throw new Error();
   const form = document.forms[0];
   form.elements.id_token.value = token;
   form.submit();
 } catch {
   starting.hidden = signing.hidden = true;
   document.getElementById("error").hidden = false;
 }
})();
</script>
</body>
</html>`;
	return { html, policy };
}

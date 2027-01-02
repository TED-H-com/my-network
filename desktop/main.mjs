import { join } from "node:path";
import { app, BrowserWindow, dialog, Menu, session, shell } from "electron";
import { launchService } from "./runtime.mjs";

const runtime = app.isPackaged
	? join(process.resourcesPath, "runtime")
	: join(import.meta.dirname, "stage");
let main;
let service;
let exiting = false;
let origin;
let zh = true;
const label = (chinese, english) => (zh ? chinese : english);

function failure(reason) {
	if (exiting) return;
	exiting = true;
	const message =
		reason === "locked"
			? label(
					"其他程式正在使用名片資料。請先關閉它，再重新開啟我的人脈。",
					"Another process is using these contacts. Close it and reopen My Network.",
				)
			: label(
					"本機服務無法執行。請確認資料夾可寫入，再重新開啟我的人脈。",
					"The local service stopped. Check that your data folder is writable and reopen My Network.",
				);
	dialog.showErrorBox("My Network", message);
	app.quit();
}

function local(url) {
	const parsed = URL.parse(url);
	return !!origin && parsed?.protocol === "http:" && parsed.origin === origin;
}

async function external(url) {
	const parsed = URL.parse(url);
	if (!parsed || !["http:", "https:", "mailto:", "tel:"].includes(parsed.protocol)) return;
	if (parsed.username || parsed.password) return;
	const { response } = await dialog.showMessageBox({
		type: "question",
		buttons: [label("取消", "Cancel"), label("開啟", "Open")],
		cancelId: 0,
		message: label("要用其他應用程式開啟這個連結嗎？", "Open this link outside My Network?"),
		detail: parsed.href,
	});
	if (response === 1) await shell.openExternal(parsed.href);
}

const webPreferences = {
	nodeIntegration: false,
	contextIsolation: true,
	sandbox: true,
	webSecurity: true,
	webviewTag: false,
	devTools: !app.isPackaged,
};
function protect(_event, contents) {
	contents.on("will-attach-webview", (event) => event.preventDefault());
	contents.on("will-frame-navigate", (event) => {
		if (local(event.url)) return;
		event.preventDefault();
		if (event.isMainFrame) void external(event.url).catch(() => {});
	});
	contents.on("will-redirect", (event) => {
		if (!local(event.url)) event.preventDefault();
	});
	contents.setWindowOpenHandler(({ url }) => {
		if (local(url)) {
			return { action: "allow", overrideBrowserWindowOptions: { webPreferences } };
		}
		void external(url).catch(() => {});
		return { action: "deny" };
	});
}

async function start() {
	await app.whenReady();
	zh = app.getLocale().startsWith("zh");
	const profile = session.defaultSession;
	profile.setPermissionCheckHandler((_contents, permission, url, details) => {
		if (!local(url)) return false;
		return (
			permission === "clipboard-sanitized-write" ||
			(permission === "media" && details.mediaType === "video")
		);
	});
	profile.setPermissionRequestHandler((_contents, permission, allow, details) => {
		if (!local(details.requestingUrl) || !details.isMainFrame) return allow(false);
		if (permission === "clipboard-sanitized-write") return allow(true);
		if (permission !== "media" || details.mediaTypes?.join() !== "video") return allow(false);
		dialog
			.showMessageBox({
				type: "question",
				buttons: [label("取消", "Cancel"), label("允許", "Allow")],
				cancelId: 0,
				message: label("允許使用相機拍攝名片嗎？", "Allow camera access to capture cards?"),
			})
			.then(
				({ response }) => allow(response === 1),
				() => allow(false),
			);
	});
	app.on("web-contents-created", protect);
	Menu.setApplicationMenu(
		Menu.buildFromTemplate([
			...(process.platform === "darwin" ? [{ role: "appMenu" }] : []),
			{
				label: label("檔案", "File"),
				submenu: [
					{
						label: label("列印", "Print"),
						accelerator: "CmdOrCtrl+P",
						click: (_, win) => win?.webContents.print(),
					},
					{ role: "close" },
					...(process.platform !== "darwin" ? [{ role: "quit" }] : []),
				],
			},
			{ role: "editMenu" },
			{
				label: label("檢視", "View"),
				submenu: [
					{ role: "resetZoom" },
					{ role: "zoomIn" },
					{ role: "zoomOut" },
					{ role: "togglefullscreen" },
				],
			},
			{ role: "windowMenu" },
		]),
	);
	main = new BrowserWindow({
		title: "My Network",
		width: 1350,
		height: 880,
		minWidth: 390,
		minHeight: 520,
		backgroundColor: "#f8fafc",
		icon: join(runtime, "dist", "web", "icon-512.png"),
		webPreferences,
	});
	main.once("closed", () => {
		main = null;
	});
	await main.loadFile(join(import.meta.dirname, "loading.html"));
	// Updates ship the complete client. Keep cookies, preferences and the
	// offline capture queue but do not reuse an old service worker or shell.
	await profile.clearStorageData({ storages: ["serviceworkers", "cachestorage"] });
	if (!main) return;
	service = launchService(runtime, join(app.getPath("userData"), "data"));
	const { url } = await service.ready;
	if (!main) return;
	service.done.then(() => failure("startup"));
	origin = new URL(url).origin;
	await main.loadURL(url);
}

if (!app.requestSingleInstanceLock()) {
	app.quit();
} else {
	app.on("second-instance", () => {
		if (main?.isMinimized()) main.restore();
		main?.focus();
	});
	app.on("window-all-closed", () => app.quit());
	app.on("will-quit", (event) => {
		exiting = true;
		if (!service) return;
		event.preventDefault();
		const child = service;
		service = null;
		child.close().then(() => app.quit());
	});
	start().catch((error) => failure(error.message));
}

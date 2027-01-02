const { cp } = require("node:fs/promises");
const { join } = require("node:path");
const { version } = require("../package.json");

module.exports = {
	appId: "com.ted-h.my-network",
	productName: "My Network",
	extraMetadata: { version },
	icon: "../src/web/public/icon-512.png",
	files: ["main.mjs", "runtime.mjs", "loading.html"],
	// The default Electron file matcher drops nested node_modules.
	afterPack: async ({ appOutDir, packager }) => {
		const target = join(packager.getResourcesDir(appOutDir), "runtime");
		await cp(join(__dirname, "stage"), target, { recursive: true, verbatimSymlinks: true });
	},
	npmRebuild: false,
	asar: true,
	toolsets: { appimage: "1.0.3" },
	publish: null,
	linux: {
		target: ["AppImage"],
		category: "Office",
		syncDesktopName: true,
		executableName: "my-network",
		executableArgs: [],
		artifactName: `My-Network-${version}-linux-x64.AppImage`,
	},
	mac: {
		target: ["dmg"],
		...(process.env.CSC_LINK ? {} : { identity: "-" }),
		category: "public.app-category.productivity",
		extendInfo: { NSCameraUsageDescription: "Capture business cards. 拍攝名片。" },
		artifactName: `My-Network-${version}-mac-arm64.dmg`,
	},
	win: { target: ["nsis"], artifactName: `My-Network-${version}-windows-x64.exe` },
	nsis: { oneClick: true, perMachine: false, deleteAppDataOnUninstall: false },
};

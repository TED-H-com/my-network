import { AppError } from "../../../src/shared/errors.ts";
import type { Row } from "../../../tools/bench/harness.ts";

type Measurement = Pick<Row, "median" | "p95"> &
	Record<"suite" | "size" | "dialect" | "name", string>;

export function timing({ median, p95 }: Pick<Row, "median" | "p95">) {
	const value = (ms: number) =>
		ms >= 1000 ? (ms / 1000).toFixed(1) : ms.toFixed(median < 50 ? 1 : 0);
	const unit = (ms: number) => (ms >= 1000 ? "s" : "ms");
	return `${value(median)}${unit(median) === unit(p95) ? "" : ` ${unit(median)}`} / ${value(p95)} ${unit(p95)}`;
}

export function selectBench(rows: readonly Measurement[]) {
	function line(suite: Row["suite"], name: string, size: string, zh: string, en: string) {
		const dialects =
			suite === "imaging" || suite === "faces"
				? ["none"]
				: suite === "cards"
					? ["sqlite"]
					: ["sqlite", "postgres"];
		const cells = dialects.map((dialect) => {
			const row = rows.find(
				(r) => r.suite === suite && r.name === name && r.size === size && r.dialect === dialect,
			);
			if (!row || !Number.isFinite(row.median) || !Number.isFinite(row.p95))
				throw new AppError(
					"internal",
					`Missing benchmark: ${suite} / ${name} / ${size} / ${dialect}`,
				);
			return timing(row);
		});
		return {
			label: { "zh-TW": zh, en },
			cells,
			detail: suite === "api" ? name : suite === "imaging" ? size : "",
		};
	}
	const people = "5000 people";
	return [
		{
			title: { "zh-TW": "日常畫面，5000 位聯絡人", en: "Everyday screens, 5000 people" },
			compare: true,
			rows: [
				line("api", "GET /api/people", people, "聯絡人清單", "Contact list"),
				line("api", "GET /api/people?q=林", people, "關鍵字搜尋", "Keyword search"),
				line("api", "GET /api/people/:id", people, "聯絡人頁面", "Person page"),
				line("api", "GET /api/dashboard", people, "總覽", "Overview"),
			],
		},
		{
			title: { "zh-TW": "名片、照片與人臉", en: "Cards, pictures and faces" },
			compare: false,
			rows: [
				line(
					"imaging",
					"Normalize + outline + warp",
					"3000×2250 JPEG",
					"名片照片校正（找邊框與透視校正）",
					"Card photo outline and perspective correction",
				),
				line(
					"pipeline",
					"Upload → prepare → read → draft",
					"1 card",
					"新增一張名片到草稿（AI 模擬立即回覆）",
					"New card to draft (immediate AI mock)",
				),
				line("faces", "Engine start", "1 portrait", "人臉引擎啟動", "Face engine start"),
				line(
					"faces",
					"Detect + embed 606×800",
					"1 portrait",
					"人臉偵測與特徵 606×800",
					"Detect and embed 606×800",
				),
				line(
					"faces",
					"Detect + embed 4096×3072",
					"1 portrait",
					"人臉偵測與特徵 4096×3072",
					"Detect and embed 4096×3072",
				),
				line("cards", "Digital card SVG", "1 role", "數位名片 SVG", "Digital card SVG"),
				line("cards", "SVG to PNG, 300 dpi", "1 role", "SVG 轉 PNG 300 dpi", "SVG to PNG, 300 dpi"),
				line("cards", "Card sheet PDF", "1 role", "名片 PDF", "Card sheet PDF"),
				line(
					"cards",
					"Scan sheet PDF",
					"10 cards",
					"10 張名片的等比例掃描頁 PDF",
					"True-size scan sheet of 10 cards (PDF)",
				),
			],
		},
		{
			title: { "zh-TW": "搬移資料，5000 位聯絡人", en: "Moving data, 5000 people" },
			compare: true,
			rows: [
				line("export", "vCard 3.0", people, "匯出 vCard 3.0", "Export vCard 3.0"),
				line("export", "Google CSV", people, "匯出 Google CSV", "Export Google CSV"),
				line(
					"backup",
					"ZIP with 50 cards",
					people,
					"備份（含 50 張名片）",
					"Backup ZIP with 50 cards",
				),
				line(
					"backup",
					"Restore ZIP with 50 cards",
					people,
					"還原（含 50 張名片）",
					"Restore ZIP with 50 cards",
				),
				// The READMEs report a separate batch import run after the original bench.json.
				{
					label: { "zh-TW": "匯入預覽 vCard 3.0", en: "Import preview, vCard 3.0" },
					detail: "",
					cells: ["0.414 / 0.439 s", "0.521 / 0.524 s"],
				},
				{
					label: { "zh-TW": "匯入套用 vCard 3.0", en: "Import apply, vCard 3.0" },
					detail: "",
					cells: ["1.323 / 1.418 s", "3.826 / 3.833 s"],
				},
			],
		},
	];
}

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import sharp from "sharp";
import { REPO_ROOT } from "./server.ts";

/**
 * Accessibility measurements for the a11y probes. Everything runs in the page against computed
 * styles and layout, so the numbers in the report come from the shipped client, not from tokens.
 */

export type Language = "zh-TW" | "en";

export const LANGUAGES: readonly Language[] = ["zh-TW", "en"];

/** The app keeps the UI language in local storage; set it before the first navigation. */
export async function setUiLanguage(page: Page, language: Language): Promise<void> {
	await page.addInitScript((value) => localStorage.setItem("my-network.language", value), language);
}

/** Where survey output is written (inside the ignored test-results folder). */
export async function saveJson(name: string, data: unknown): Promise<string> {
	const dir = join(REPO_ROOT, "test-results", "a11y");
	await mkdir(dir, { recursive: true });
	const file = join(dir, `${name}.json`);
	await writeFile(file, `${JSON.stringify(data, null, 1)}\n`);
	return file;
}

export interface AxLine {
	readonly role: string;
	readonly name: string;
	readonly level: number | null;
	readonly raw: string;
}

const ROLE_LINE = /^\s*- ([a-z]+)(?: "((?:[^"\\]|\\.)*)")?(.*)$/;

/** Parses Playwright's ARIA snapshot (computed roles and names, hidden content excluded). */
export async function axLines(scope: Locator): Promise<AxLine[]> {
	const snapshot = await scope.ariaSnapshot();
	const lines: AxLine[] = [];
	for (const raw of snapshot.split("\n")) {
		const match = ROLE_LINE.exec(raw);
		if (!match) continue;
		const [, role = "", name = "", rest = ""] = match;
		if (role === "text" || role === "url") continue;
		const level = /\[level=(\d)\]/.exec(rest);
		lines.push({
			role,
			name: name.replace(/\\"/g, '"'),
			level: level ? Number(level[1]) : null,
			raw,
		});
	}
	return lines;
}

export interface Structure {
	readonly title: string;
	readonly lang: string;
	readonly headings: { level: number; name: string }[];
	readonly landmarks: { role: string; name: string }[];
	readonly nameless: string[];
	readonly images: string[];
	readonly problems: string[];
}

const NAMED_ROLES = new Set([
	"button",
	"link",
	"textbox",
	"searchbox",
	"combobox",
	"checkbox",
	"radio",
	"switch",
	"slider",
	"spinbutton",
	"menuitem",
	"tab",
	"img",
	"dialog",
	"listbox",
	"option",
]);
const LANDMARKS = new Set([
	"main",
	"navigation",
	"banner",
	"contentinfo",
	"complementary",
	"region",
	"form",
	"search",
]);

/** Headings, landmarks, unnamed controls, title and language of what is on screen now. */
export async function structure(page: Page): Promise<Structure> {
	const lines = await axLines(page.locator("body"));
	const headings = lines
		.filter((line) => line.role === "heading")
		.map((line) => ({ level: line.level ?? 0, name: line.name }));
	const landmarks = lines
		.filter((line) => LANDMARKS.has(line.role))
		.map((line) => ({ role: line.role, name: line.name }));
	const nameless = lines
		.filter((line) => NAMED_ROLES.has(line.role) && line.name.trim() === "")
		.map((line) => line.raw.trim());
	const images = [
		...new Set(lines.filter((line) => line.role === "img").map((line) => line.name)),
	].slice(0, 20);
	const problems: string[] = [];
	const ones = headings.filter((heading) => heading.level === 1);
	if (ones.length !== 1) problems.push(`h1 count ${ones.length}`);
	let previous = 0;
	for (const heading of headings) {
		if (previous > 0 && heading.level > previous + 1)
			problems.push(`skipped h${previous} -> h${heading.level} "${heading.name}"`);
		if (previous === 0 && heading.level > 1)
			problems.push(`first heading is h${heading.level} "${heading.name}"`);
		previous = heading.level;
	}
	if (!landmarks.some((landmark) => landmark.role === "main")) problems.push("no main landmark");
	if (landmarks.filter((landmark) => landmark.role === "main").length > 1)
		problems.push("several main landmarks");
	const seen = new Map<string, number>();
	for (const landmark of landmarks) {
		if (landmark.role === "region") continue;
		const key = `${landmark.role}|${landmark.name}`;
		seen.set(key, (seen.get(key) ?? 0) + 1);
	}
	for (const [key, count] of seen)
		if (count > 1) problems.push(`duplicate landmark ${key} x${count}`);
	for (const line of nameless) problems.push(`no name: ${line}`);
	const { title, lang } = await page.evaluate(() => ({
		title: document.title,
		lang: document.documentElement.lang,
	}));
	return { title, lang, headings, landmarks, nameless, images, problems };
}

/** The in-page measuring code. It is self-contained because Playwright serializes it. */
function runtime(): void {
	type RGBA = [number, number, number, number];
	const holder = window as unknown as { __a11y?: unknown };
	if (holder.__a11y) return;
	const canvas = document.createElement("canvas");
	canvas.width = 1;
	canvas.height = 1;
	const context = canvas.getContext("2d", { willReadFrequently: true });
	const cache = new Map<string, RGBA>();
	const parse = (css: string): RGBA => {
		const known = cache.get(css);
		if (known) return known;
		if (!context) return [0, 0, 0, 0];
		context.clearRect(0, 0, 1, 1);
		context.fillStyle = "rgba(0, 0, 0, 0)";
		context.fillStyle = css;
		context.fillRect(0, 0, 1, 1);
		const data = context.getImageData(0, 0, 1, 1).data;
		const value: RGBA = [data[0] ?? 0, data[1] ?? 0, data[2] ?? 0, (data[3] ?? 0) / 255];
		cache.set(css, value);
		return value;
	};
	const channel = (value: number) => {
		const c = value / 255;
		return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
	};
	const luminance = (color: RGBA) =>
		0.2126 * channel(color[0]) + 0.7152 * channel(color[1]) + 0.0722 * channel(color[2]);
	const ratio = (a: RGBA, b: RGBA) => {
		const la = luminance(a);
		const lb = luminance(b);
		return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
	};
	const over = (top: RGBA, bottom: RGBA): RGBA => {
		const alpha = top[3] + bottom[3] * (1 - top[3]);
		if (alpha === 0) return [0, 0, 0, 0];
		const mix = (i: 0 | 1 | 2) => (top[i] * top[3] + bottom[i] * bottom[3] * (1 - top[3])) / alpha;
		return [mix(0), mix(1), mix(2), alpha];
	};
	const hex = (color: RGBA) =>
		`#${[color[0], color[1], color[2]]
			.map((c) => Math.round(c).toString(16).padStart(2, "0"))
			.join("")}`;
	const backgroundOf = (start: Element | null): { color: RGBA; complex: boolean } => {
		const layers: RGBA[] = [];
		let complex = false;
		for (let node = start; node; node = node.parentElement) {
			const style = getComputedStyle(node);
			if (style.backgroundImage !== "none") complex = true;
			const color = parse(style.backgroundColor);
			if (color[3] > 0) layers.push(color);
			if (color[3] >= 1) break;
		}
		let color: RGBA = [255, 255, 255, 1];
		for (let i = layers.length - 1; i >= 0; i--) {
			const layer = layers[i];
			if (layer) color = over(layer, color);
		}
		return { color, complex };
	};
	const opacityOf = (start: Element) => {
		let value = 1;
		for (let node: Element | null = start; node; node = node.parentElement)
			value *= Number(getComputedStyle(node).opacity);
		return value;
	};
	const describe = (element: Element) => {
		const parts: string[] = [];
		for (let node: Element | null = element; node && parts.length < 3; node = node.parentElement) {
			let part = node.tagName.toLowerCase();
			if (node.id) part += `#${node.id}`;
			const role = node.getAttribute("role");
			if (role) part += `[role=${role}]`;
			const label = node.getAttribute("aria-label");
			if (label) part += `[aria-label="${label.slice(0, 30)}"]`;
			const classes = (node.getAttribute("class") ?? "").split(/\s+/).filter(Boolean);
			if (classes.length) part += `.${classes.slice(0, 4).join(".")}`;
			parts.unshift(part);
		}
		return parts.join(" > ");
	};
	const hidden = (element: Element): boolean => {
		if (!element.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return true;
		for (let node: Element | null = element; node; node = node.parentElement) {
			const style = getComputedStyle(node);
			const rect = node.getBoundingClientRect();
			if (rect.width <= 1 && rect.height <= 1 && style.overflow !== "visible") return true;
			if (style.clip === "rect(0px, 0px, 0px, 0px)" || style.clipPath === "inset(50%)") return true;
		}
		return false;
	};
	const inactive = (element: Element) => {
		if (
			element.closest(
				"button:disabled, input:disabled, select:disabled, textarea:disabled, [aria-disabled='true'], fieldset:disabled",
			)
		)
			return true;
		const label = element.closest("label");
		const control = label?.control;
		return !!control && (control as HTMLInputElement).disabled;
	};
	const textContrast = () => {
		const results: {
			text: string;
			ratio: number;
			required: number;
			fg: string;
			bg: string;
			size: number;
			weight: number;
			complex: boolean;
			inactive: boolean;
			ariaHidden: boolean;
			opacity: number;
			selector: string;
		}[] = [];
		const seen = new Set<Element>();
		const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
		for (let node = walker.nextNode(); node; node = walker.nextNode()) {
			const text = (node.textContent ?? "").trim();
			const element = node.parentElement;
			if (!text || !element || seen.has(element)) continue;
			seen.add(element);
			if (element.closest("script, style, noscript, template, title")) continue;
			if (hidden(element)) continue;
			const range = document.createRange();
			range.selectNodeContents(node);
			const box = range.getBoundingClientRect();
			if (box.width < 1 || box.height < 1) continue;
			const style = getComputedStyle(element);
			const size = Number.parseFloat(style.fontSize);
			const weight = Number(style.fontWeight) || 400;
			const large = size >= 24 || (size >= 18.66 && weight >= 700);
			const background = backgroundOf(element);
			const opacity = opacityOf(element);
			const raw = parse(style.webkitTextFillColor || style.color);
			const fg = over([raw[0], raw[1], raw[2], raw[3] * opacity], background.color);
			results.push({
				text: text.slice(0, 50),
				ratio: Math.round(ratio(fg, background.color) * 100) / 100,
				required: large ? 3 : 4.5,
				fg: hex(fg),
				bg: hex(background.color),
				size,
				weight,
				complex: background.complex,
				inactive: inactive(element),
				ariaHidden: !!element.closest("[aria-hidden='true']"),
				opacity: Math.round(opacity * 100) / 100,
				selector: describe(element),
			});
		}
		return results;
	};
	const placeholders = () => {
		const results: { selector: string; ratio: number; fg: string; bg: string; text: string }[] = [];
		for (const element of document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
			"input[placeholder], textarea[placeholder]",
		)) {
			if (hidden(element) || element.value !== "" || element.disabled) continue;
			const background = backgroundOf(element).color;
			const raw = parse(getComputedStyle(element, "::placeholder").color);
			const fg = over(raw, background);
			results.push({
				selector: describe(element),
				ratio: Math.round(ratio(fg, background) * 100) / 100,
				fg: hex(fg),
				bg: hex(background),
				text: element.placeholder.slice(0, 40),
			});
		}
		return results;
	};
	const boundaries = () => {
		const results: {
			selector: string;
			kind: string;
			name: string;
			borderWidth: number;
			border: string;
			fill: string;
			outside: string;
			borderRatio: number;
			fillRatio: number;
			boxShadow: string;
		}[] = [];
		for (const element of document.querySelectorAll<HTMLElement>(
			"input:not([type=hidden]), select, textarea, [role=switch], [role=checkbox]:not(input), [role=radio]:not(input)",
		)) {
			if (hidden(element) || element.matches(":disabled")) continue;
			// A switch draws its track in its first child; the button itself is transparent.
			const visual =
				element.getAttribute("role") === "switch"
					? (element.firstElementChild ?? element)
					: element;
			const style = getComputedStyle(visual);
			// Native checkboxes and radios are drawn by the browser, not by these colours.
			if (
				/^(checkbox|radio)$/.test((element as HTMLInputElement).type) &&
				style.appearance !== "none"
			)
				continue;
			const outside = backgroundOf(element.parentElement).color;
			const fill = over(parse(style.backgroundColor), outside);
			const width = Number.parseFloat(style.borderTopWidth);
			const border = width > 0 ? over(parse(style.borderTopColor), fill) : fill;
			const labelled =
				element.getAttribute("aria-label") ??
				(element as HTMLInputElement).labels?.[0]?.textContent ??
				"";
			results.push({
				selector: describe(element),
				kind:
					element.getAttribute("role") ??
					`${element.tagName.toLowerCase()}:${(element as HTMLInputElement).type ?? ""}`,
				name: labelled.trim().slice(0, 40),
				borderWidth: width,
				border: hex(border),
				fill: hex(fill),
				outside: hex(outside),
				borderRatio: Math.round(ratio(border, outside) * 100) / 100,
				fillRatio: Math.round(ratio(fill, outside) * 100) / 100,
				boxShadow: style.boxShadow,
			});
		}
		return results;
	};
	const TARGETS =
		"a[href], button, input:not([type=hidden]), select, textarea, summary, [role=button], [role=link], [role=checkbox], [role=radio], [role=switch], [role=tab], [role=menuitem], [role=option], [tabindex]:not([tabindex='-1'])";
	const expand = (element: Element, rect: DOMRect) => {
		let { left, top, right, bottom } = rect;
		for (const pseudo of ["::before", "::after"]) {
			const style = getComputedStyle(element, pseudo);
			if (style.content === "none" || style.position !== "absolute") continue;
			const inset = (value: string) => (value.endsWith("px") ? Number.parseFloat(value) : 0);
			left = Math.min(left, rect.left + inset(style.left));
			top = Math.min(top, rect.top + inset(style.top));
			right = Math.max(right, rect.right - inset(style.right));
			bottom = Math.max(bottom, rect.bottom - inset(style.bottom));
		}
		return { left, top, right, bottom };
	};
	const targets = () => {
		type Box = {
			element: Element;
			left: number;
			top: number;
			right: number;
			bottom: number;
			inline: boolean;
		};
		const boxes: Box[] = [];
		const used = new Set<Element>();
		for (const candidate of document.querySelectorAll(TARGETS)) {
			let element: Element = candidate;
			if (candidate.matches(":disabled") || candidate.getAttribute("aria-disabled") === "true")
				continue;
			if (candidate instanceof HTMLInputElement) {
				const label = candidate.closest("label") ?? candidate.labels?.[0];
				if (label && (hidden(candidate) || label.contains(candidate))) element = label;
			}
			if (used.has(element) || hidden(element)) continue;
			used.add(element);
			const rect = element.getBoundingClientRect();
			if (rect.width === 0 || rect.height === 0) continue;
			const style = getComputedStyle(element);
			if (style.pointerEvents === "none") continue;
			const parentText = Array.from(element.parentElement?.childNodes ?? []).some(
				(child) => child.nodeType === Node.TEXT_NODE && (child.textContent ?? "").trim() !== "",
			);
			boxes.push({
				element,
				...expand(element, rect),
				inline: style.display === "inline" && parentText,
			});
		}
		const results: {
			selector: string;
			name: string;
			width: number;
			height: number;
			conflict: string;
		}[] = [];
		for (const box of boxes) {
			const width = box.right - box.left;
			const height = box.bottom - box.top;
			if ((width >= 24 && height >= 24) || box.inline) continue;
			const cx = (box.left + box.right) / 2;
			const cy = (box.top + box.bottom) / 2;
			let conflict = "";
			for (const other of boxes) {
				if (
					other === box ||
					other.element.contains(box.element) ||
					box.element.contains(other.element)
				)
					continue;
				const dx = Math.max(other.left - cx, 0, cx - other.right);
				const dy = Math.max(other.top - cy, 0, cy - other.bottom);
				const otherSmall = other.right - other.left < 24 || other.bottom - other.top < 24;
				const ox = (other.left + other.right) / 2;
				const oy = (other.top + other.bottom) / 2;
				if (Math.hypot(dx, dy) < 12 || (otherSmall && Math.hypot(ox - cx, oy - cy) < 24)) {
					conflict = describe(other.element);
					break;
				}
			}
			if (!conflict) continue;
			results.push({
				selector: describe(box.element),
				name: (box.element.getAttribute("aria-label") ?? box.element.textContent ?? "")
					.trim()
					.slice(0, 40),
				width: Math.round(width * 10) / 10,
				height: Math.round(height * 10) / 10,
				conflict,
			});
		}
		return results;
	};
	const scroller = (element: Element) => {
		for (
			let node = element.parentElement;
			node && node !== document.body;
			node = node.parentElement
		) {
			const overflow = getComputedStyle(node).overflowX;
			if (
				overflow === "auto" ||
				overflow === "scroll" ||
				overflow === "hidden" ||
				overflow === "clip"
			)
				return true;
		}
		return false;
	};
	const overflow = () => {
		const width = document.documentElement.clientWidth;
		const offenders: string[] = [];
		for (const element of document.body.querySelectorAll("*")) {
			const rect = element.getBoundingClientRect();
			if (rect.width === 0 || rect.right <= width + 1 || hidden(element) || scroller(element))
				continue;
			offenders.push(`${describe(element)} right=${Math.round(rect.right)}`);
			if (offenders.length >= 8) break;
		}
		const scrollers: string[] = [];
		for (const element of document.body.querySelectorAll<HTMLElement>("*")) {
			const x = getComputedStyle(element).overflowX;
			if ((x === "auto" || x === "scroll") && element.scrollWidth > element.clientWidth + 1)
				scrollers.push(`${describe(element)} ${element.scrollWidth}/${element.clientWidth}`);
		}
		return {
			width,
			scrollWidth: document.documentElement.scrollWidth,
			offenders,
			scrollers: scrollers.slice(0, 8),
		};
	};
	// An ellipsis hides characters as soon as one line of text is wider than its box, even by a
	// fraction of a pixel, while scrollWidth is rounded. Compare that line's own width instead.
	const cutLine = (element: HTMLElement, style: CSSStyleDeclaration) => {
		if (style.textOverflow !== "ellipsis" || style.whiteSpace !== "nowrap") return false;
		const range = document.createRange();
		range.selectNodeContents(element);
		const sides = [
			style.paddingLeft,
			style.paddingRight,
			style.borderLeftWidth,
			style.borderRightWidth,
		].reduce((sum, value) => sum + Number.parseFloat(value), 0);
		return (
			range.getBoundingClientRect().width > element.getBoundingClientRect().width - sides + 0.05
		);
	};
	const clipped = () => {
		const state = new Map<Element, boolean>();
		for (const element of document.body.querySelectorAll<HTMLElement>("*")) {
			const style = getComputedStyle(element);
			const clips =
				["hidden", "clip"].includes(style.overflowX) ||
				["hidden", "clip"].includes(style.overflowY) ||
				style.textOverflow === "ellipsis" ||
				style.webkitLineClamp !== "none";
			if (!clips || !(element.textContent ?? "").trim() || hidden(element)) continue;
			state.set(
				element,
				cutLine(element, style) ||
					element.scrollWidth > element.clientWidth + 1 ||
					element.scrollHeight > element.clientHeight + 1,
			);
		}
		return state;
	};
	const SPACING =
		"* { line-height: 1.5 !important; letter-spacing: 0.12em !important; word-spacing: 0.16em !important; } p { margin-bottom: 2em !important; }";
	const textSpacing = async () => {
		const before = clipped();
		const widthBefore = document.documentElement.scrollWidth;
		const sheet = new CSSStyleSheet();
		sheet.replaceSync(SPACING);
		document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
		await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
		const after = clipped();
		const lost: string[] = [];
		for (const [element, clip] of after) {
			if (!clip || before.get(element) === true) continue;
			const html = element as HTMLElement;
			lost.push(
				`${describe(element)} "${(element.textContent ?? "").trim().slice(0, 40)}" ${html.scrollWidth}x${html.scrollHeight} in ${html.clientWidth}x${html.clientHeight}`,
			);
		}
		const widthAfter = document.documentElement.scrollWidth;
		document.adoptedStyleSheets = document.adoptedStyleSheets.filter((item) => item !== sheet);
		return {
			lost: lost.slice(0, 20),
			widthBefore,
			widthAfter,
			viewport: document.documentElement.clientWidth,
		};
	};
	const obscured = () => {
		const element = document.activeElement;
		if (!element || element === document.body)
			return { points: 0, visible: 0, cover: "", rect: "" };
		const rect = element.getBoundingClientRect();
		let points = 0;
		let visible = 0;
		let cover = "";
		for (const fx of [0.02, 0.25, 0.5, 0.75, 0.98])
			for (const fy of [0.04, 0.3, 0.5, 0.7, 0.96]) {
				const x = rect.left + rect.width * fx;
				const y = rect.top + rect.height * fy;
				if (x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) continue;
				points += 1;
				const hit = document.elementFromPoint(x, y);
				if (hit && (hit === element || element.contains(hit) || hit.contains(element)))
					visible += 1;
				else if (hit && !cover) cover = describe(hit);
			}
		const box = `${Math.round(rect.left)},${Math.round(rect.top)} ${Math.round(rect.width)}x${Math.round(rect.height)} in ${window.innerWidth}x${window.innerHeight}`;
		return { points, visible, cover, rect: box };
	};
	const animations = () =>
		document.getAnimations().map((animation) => {
			const timing = animation.effect?.getComputedTiming();
			const target = (animation.effect as KeyframeEffect | null)?.target;
			return {
				name:
					(animation as CSSAnimation).animationName ??
					(animation as CSSTransition).transitionProperty ??
					animation.constructor.name,
				type: animation.constructor.name,
				duration: Number(timing?.duration ?? 0),
				iterations: Number(timing?.iterations ?? 0),
				target: target ? describe(target) : "",
			};
		});
	// Segmented controls (visually hidden radios inside labels): how the chosen segment stands out
	// from the track it sits in, and how much its text colour changes from an unchosen segment.
	const segments = () =>
		Array.from(document.querySelectorAll("fieldset"))
			.filter((set) => set.querySelector("input[type=radio].sr-only") && !hidden(set))
			.map((set) => {
				const track = backgroundOf(set).color;
				const labels = Array.from(set.querySelectorAll("label"));
				const chosen = labels.find((label) => label.querySelector("input:checked"));
				const other = labels.find((label) => label !== chosen);
				const style = chosen ? getComputedStyle(chosen) : null;
				const fill = chosen ? backgroundOf(chosen).color : track;
				const border =
					style && Number.parseFloat(style.borderTopWidth) > 0
						? over(parse(style.borderTopColor), track)
						: track;
				const text = (label: Element | undefined) =>
					label ? over(parse(getComputedStyle(label).color), backgroundOf(label).color) : track;
				const round = (value: number) => Math.round(value * 100) / 100;
				return {
					name: set.getAttribute("aria-label") ?? "",
					selected: chosen?.textContent?.trim() ?? "",
					track: hex(track),
					fill: hex(fill),
					border: hex(border),
					fillRatio: round(ratio(fill, track)),
					borderRatio: round(ratio(border, track)),
					textChange: round(ratio(text(chosen), text(other))),
				};
			});
	holder.__a11y = {
		textContrast,
		placeholders,
		boundaries,
		targets,
		overflow,
		textSpacing,
		obscured,
		animations,
		segments,
	};
}

interface Runtime {
	textContrast(): ContrastResult[];
	placeholders(): { selector: string; ratio: number; fg: string; bg: string; text: string }[];
	boundaries(): BoundaryResult[];
	targets(): TargetResult[];
	overflow(): OverflowResult;
	textSpacing(): Promise<SpacingResult>;
	obscured(): { points: number; visible: number; cover: string; rect: string };
	animations(): AnimationResult[];
	segments(): SegmentResult[];
}

export interface SegmentResult {
	name: string;
	selected: string;
	track: string;
	fill: string;
	border: string;
	fillRatio: number;
	borderRatio: number;
	textChange: number;
}

export interface ContrastResult {
	text: string;
	ratio: number;
	required: number;
	fg: string;
	bg: string;
	size: number;
	weight: number;
	complex: boolean;
	inactive: boolean;
	ariaHidden: boolean;
	opacity: number;
	selector: string;
}
export interface BoundaryResult {
	selector: string;
	kind: string;
	name: string;
	borderWidth: number;
	border: string;
	fill: string;
	outside: string;
	borderRatio: number;
	fillRatio: number;
	boxShadow: string;
}
export interface TargetResult {
	selector: string;
	name: string;
	width: number;
	height: number;
	conflict: string;
}
export interface OverflowResult {
	width: number;
	scrollWidth: number;
	offenders: string[];
	scrollers: string[];
}
export interface SpacingResult {
	lost: string[];
	widthBefore: number;
	widthAfter: number;
	viewport: number;
}
export interface AnimationResult {
	name: string;
	type: string;
	duration: number;
	iterations: number;
	target: string;
}

type Method = keyof Runtime;

/** Runs one measurement in the page, installing the measuring code first if needed. */
export async function measure<M extends Method>(
	page: Page,
	method: M,
): Promise<Awaited<ReturnType<Runtime[M]>>> {
	await page.evaluate(runtime);
	return (await page.evaluate(
		(name) => (window as unknown as { __a11y: Record<string, () => unknown> }).__a11y[name]?.(),
		method,
	)) as Awaited<ReturnType<Runtime[M]>>;
}

/** Text whose contrast is below the WCAG 1.4.3 minimum (inactive controls excluded). */
export async function contrastFailures(page: Page): Promise<ContrastResult[]> {
	return (await measure(page, "textContrast")).filter(
		(item) => !item.inactive && !item.complex && item.ratio < item.required,
	);
}

export interface FocusedInfo {
	readonly tag: string;
	readonly isBody: boolean;
	readonly name: string;
	readonly text: string;
	readonly inDialog: boolean;
	readonly focusVisible: boolean;
}

/** What has keyboard focus now. */
export async function focused(page: Page): Promise<FocusedInfo> {
	return page.evaluate(() => {
		const active = document.activeElement;
		if (!active || active === document.body || active === document.documentElement)
			return {
				tag: "body",
				isBody: true,
				name: "",
				text: "",
				inDialog: false,
				focusVisible: false,
			};
		return {
			tag: active.tagName.toLowerCase(),
			isBody: false,
			name: active.getAttribute("aria-label") ?? "",
			text: (active.textContent ?? "").trim().slice(0, 60),
			inDialog: !!active.closest("dialog, [role=dialog]"),
			focusVisible: active.matches(":focus-visible"),
		};
	});
}

/**
 * Focuses the element with the keyboard (so :focus-visible applies) and counts the pixels that
 * change around it with at least 3:1 contrast between the unfocused and focused rendering.
 */
export async function focusIndicator(
	page: Page,
	target: Locator,
): Promise<{ changed: number; focusVisible: boolean; area: number }> {
	await target.scrollIntoViewIfNeeded();
	const box = await target.boundingBox();
	if (!box) throw new Error("target has no box");
	const viewport = page.viewportSize() ?? { width: 0, height: 0 };
	const left = Math.max(0, Math.floor(box.x - 6));
	const top = Math.max(0, Math.floor(box.y - 6));
	const clip = {
		x: left,
		y: top,
		width: Math.min(viewport.width, Math.ceil(box.x + box.width + 6)) - left,
		height: Math.min(viewport.height, Math.ceil(box.y + box.height + 6)) - top,
	};
	await target.evaluate((element) => (element as HTMLElement).blur());
	await page.mouse.move(0, viewport.height - 1);
	const before = await page.screenshot({ clip, scale: "css", animations: "disabled" });
	await target.focus();
	await page.keyboard.press("Shift+Tab");
	await page.keyboard.press("Tab");
	const focusVisible = await target.evaluate((element) => element.matches(":focus-visible"));
	const after = await page.screenshot({ clip, scale: "css", animations: "disabled" });
	const a = await sharp(before).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
	const b = await sharp(after).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
	const lum = (data: Buffer, i: number) => {
		const c = (value: number) => {
			const v = value / 255;
			return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
		};
		return 0.2126 * c(data[i] ?? 0) + 0.7152 * c(data[i + 1] ?? 0) + 0.0722 * c(data[i + 2] ?? 0);
	};
	let changed = 0;
	const length = Math.min(a.data.length, b.data.length);
	for (let i = 0; i < length; i += 4) {
		const la = lum(a.data, i);
		const lb = lum(b.data, i);
		if ((Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05) >= 3) changed += 1;
	}
	return { changed, focusVisible, area: clip.width * clip.height };
}

/** Records live regions as they are inserted or changed, from the first navigation on. */
export async function recordLiveRegions(page: Page): Promise<void> {
	await page.addInitScript(() => {
		const records: { at: number; kind: string; role: string; live: string; text: string }[] = [];
		(window as unknown as { __a11yLive: typeof records }).__a11yLive = records;
		const SELECTOR = "[aria-live], [role=status], [role=alert], [role=log], output";
		const regionOf = (node: Node | null) =>
			node instanceof Element
				? node.closest(SELECTOR)
				: (node?.parentElement?.closest(SELECTOR) ?? null);
		const push = (kind: string, region: Element) =>
			records.push({
				at: Date.now(),
				kind,
				role: region.getAttribute("role") ?? region.tagName.toLowerCase(),
				live: region.getAttribute("aria-live") ?? "",
				text: (region.textContent ?? "").trim().slice(0, 120),
			});
		const start = () =>
			new MutationObserver((mutations) => {
				for (const mutation of mutations) {
					for (const added of mutation.addedNodes) {
						if (!(added instanceof Element)) continue;
						const inserted = [
							...(added.matches(SELECTOR) ? [added] : []),
							...added.querySelectorAll(SELECTOR),
						];
						for (const region of inserted)
							if ((region.textContent ?? "").trim()) push("inserted-with-content", region);
					}
					const region = regionOf(mutation.target);
					if (region && !mutation.addedNodes.length && mutation.type === "characterData")
						push("changed", region);
					else if (region && mutation.type === "childList" && mutation.target !== region.parentNode)
						push("changed", region);
				}
			}).observe(document, { childList: true, subtree: true, characterData: true });
		if (document.documentElement) start();
		else document.addEventListener("DOMContentLoaded", start);
	});
}

export interface LiveRecord {
	at: number;
	kind: string;
	role: string;
	live: string;
	text: string;
}

export async function liveRecords(page: Page): Promise<LiveRecord[]> {
	return page.evaluate(
		() => (window as unknown as { __a11yLive?: LiveRecord[] }).__a11yLive?.slice() ?? [],
	);
}

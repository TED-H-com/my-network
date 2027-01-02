import {
	ArrowDown,
	ArrowUpRight,
	ContactRound,
	Files,
	Languages,
	Layers,
	Menu,
	ScanFace,
	ScanLine,
	X,
} from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { AppError } from "../../src/shared/errors.ts";
import type { UiLanguage } from "../../src/shared/vocab.ts";
import { Button } from "../../src/web/ui/Button.tsx";
import { Card } from "../../src/web/ui/Card.tsx";
import { IconButton } from "../../src/web/ui/IconButton.tsx";
import { copy as c, releaseTag, repo, type Translate, why } from "./copy.ts";
import { Designer } from "./Designer.tsx";
import { Downloads } from "./Downloads.tsx";
import { chooseLanguage } from "./language.ts";
import { LocalApp } from "./local/LocalApp.tsx";
import { Reference } from "./Reference.tsx";
import { Core, Frame, Gallery, type Locale, warmGallery } from "./Screens.tsx";
import "./styles.css";

const key = "my-network.site.language";
function initial() {
	let stored = null;
	try {
		stored = localStorage.getItem(key);
	} catch {
		stored = null;
	}
	return chooseLanguage(
		new URLSearchParams(location.search).get("lang"),
		stored,
		navigator.languages,
	);
}

function Header({
	t,
	other,
	switchLanguage,
}: {
	t: Translate;
	other: UiLanguage;
	switchLanguage: () => void;
}) {
	const [open, setOpen] = useState(false);
	const toggle = useRef<HTMLButtonElement>(null);
	useEffect(() => {
		if (!open) return;
		document.querySelector<HTMLAnchorElement>("#navigation a")?.focus();
		function close() {
			setOpen(false);
		}
		function handleEscape(event: KeyboardEvent) {
			if (event.key === "Escape") {
				close();
				toggle.current?.focus();
			}
		}
		function click(event: MouseEvent) {
			// Opening the menu replaces the icon that may have received the click.
			if (toggle.current && !event.composedPath().includes(toggle.current)) close();
		}
		function leave(event: FocusEvent) {
			if (event.target instanceof Element && !event.target.closest("header")) close();
		}
		document.addEventListener("focusin", leave);
		document.addEventListener("keydown", handleEscape);
		document.addEventListener("click", click);
		return () => {
			document.removeEventListener("focusin", leave);
			document.removeEventListener("keydown", handleEscape);
			document.removeEventListener("click", click);
		};
	}, [open]);
	return (
		<header>
			<div className="wrap bar">
				<a href="#home" className="brand">
					<img width={42} height={42} src={`${import.meta.env.BASE_URL}icon.svg`} alt="" />
					{t(c.name)}
				</a>
				<nav id="navigation" className={open ? "open" : ""}>
					{Object.entries(c.nav).map(([id, label]) => (
						<a href={`#${id}`} key={id}>
							{t(label)}
						</a>
					))}
				</nav>
				<Button
					size="sm"
					variant="secondary"
					leadingIcon={Languages}
					onClick={switchLanguage}
					lang={other}
				>
					{t(c.other)}
				</Button>
				<IconButton
					className="md:hidden"
					label={t(c.menu)}
					icon={open ? X : Menu}
					ref={toggle}
					aria-expanded={open}
					aria-controls="navigation"
					onClick={() => setOpen(!open)}
				/>
			</div>
		</header>
	);
}

function Hero(locale: Locale) {
	const { t } = locale;
	return (
		<section id="home">
			<div className="wrap hero">
				<div className="hero-copy">
					<div className="product-name">{t(c.product)}</div>
					<h1>
						{t(c.lead)}
						<br />
						<span>{t(c.roles)}</span>
					</h1>
					<p>{t(c.intro)}</p>
					<div className="actions">
						<a href="#app">
							<ScanLine size={18} />
							{t(c.open)}
						</a>
						<a href="#download">
							{t(c.downloads)}
							<ArrowDown size={18} />
						</a>
						<a href={`${repo}/releases/tag/${releaseTag}`}>
							{t(c.release)}
							<ArrowUpRight size={16} />
						</a>
					</div>
				</div>
				<div className="devices">
					<Frame screen="people" hero {...locale} />
					<Frame screen="cards" hero {...locale} />
				</div>
			</div>
		</section>
	);
}

function Reasons({ t }: Locale) {
	return (
		<section id="why" className="wash">
			<div className="wrap">
				<h2>{t(c.why)}</h2>
				<div className="reasons">
					{why.map(([question, answer], i) => {
						const Icon = [ContactRound, Languages, ScanLine, Layers, ScanFace, Files][i] ?? Files;
						return (
							<Card key={question.en} as="article">
								<Icon aria-hidden="true" className="text-brand-700 mb-4" size={24} />
								<h3>{t(question)}</h3>
								<p>{t(answer)}</p>
							</Card>
						);
					})}
				</div>
			</div>
		</section>
	);
}

function App() {
	const [app, setApp] = useState(() => location.hash === "#app");
	useEffect(() => {
		function navigate() {
			setApp(location.hash === "#app");
		}
		window.addEventListener("hashchange", navigate);
		return () => window.removeEventListener("hashchange", navigate);
	}, []);
	const [language, setLanguage] = useState(initial);
	const t: Translate = (label) => label[language];
	const locale = { t, language };
	const other = language === "en" ? "zh-TW" : "en";
	function switchLanguage() {
		setLanguage(other);
		try {
			localStorage.setItem(key, other);
		} catch {
			/* Storage is optional in private browsing. */
		}
		const url = new URL(location.href);
		url.searchParams.set("lang", other);
		history.replaceState(null, "", url);
	}
	useLayoutEffect(() => {
		// The browser can look for the initial fragment before React mounts the sections.
		const id = location.hash.slice(1);
		if (app) window.scrollTo(0, 0);
		else if (id) document.getElementById(id)?.scrollIntoView();
	}, [app]);
	useEffect(() => {
		document.documentElement.lang = language;
		document.title = c.title[language];
		document.querySelector('meta[property="og:title"]')?.setAttribute("content", document.title);
		for (const meta of document.querySelectorAll(
			'meta[name="description"],meta[property="og:description"]',
		))
			meta.setAttribute("content", c.description[language]);
	}, [language]);
	useEffect(() => {
		if (app) return;
		if (document.readyState === "complete") warmGallery();
		else window.addEventListener("load", warmGallery, { once: true });
		return () => window.removeEventListener("load", warmGallery);
	}, [app]);
	if (app)
		return (
			<LocalApp
				language={language}
				onLanguageChange={switchLanguage}
				onClose={() => {
					location.hash = "home";
				}}
			/>
		);
	return (
		<>
			<Header t={t} other={other} switchLanguage={switchLanguage} />
			<main>
				<Hero {...locale} />
				<Downloads {...locale} />
				<Reasons {...locale} />
				<Core {...locale} />
				<Designer {...locale} />
				<Gallery {...locale} />
				<Reference {...locale} />
			</main>
			<footer className="wrap">
				<a href={repo}>GitHub</a>
				<a href={`${repo}/blob/main/LICENSE`}>MIT</a>
				<a href={`${repo}/tree/main/third_party/opencv_zoo`}>{t(c.licences)}</a>
				<a href={`${import.meta.env.BASE_URL}ocr/LICENSE.txt`}>Tesseract</a>
				<a href={`${import.meta.env.BASE_URL}ocr/LICENSE-ZXing.txt`}>ZXing WASM</a>
				<a href={`${repo}/blob/main/README.md`} lang="zh-TW">
					README 繁體中文
				</a>
				<a href={`${repo}/blob/main/README.en.md`} lang="en">
					README English
				</a>
			</footer>
		</>
	);
}

const root = document.getElementById("root");
if (!root) throw new AppError("internal", "Missing root");
createRoot(root).render(<App />);

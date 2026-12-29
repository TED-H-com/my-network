import { Contact, FileOutput, ScanFace, UserRound } from "lucide-react";
import { useState } from "react";
import { AppError } from "../../src/shared/errors.ts";
import type { UiLanguage } from "../../src/shared/vocab.ts";
import { Tabs } from "../../src/web/ui/Tabs.tsx";
import { copy as c, captions, repo, type Translate } from "./copy.ts";
import manifest from "./data/screens.json";
import { type Screen, screens } from "./data/screens.ts";

export interface Locale {
	language: UiLanguage;
	t: Translate;
}

const path = (file: string) => `${import.meta.env.BASE_URL}screens/${file}`;

// Warm both sets after the critical images so switching tabs and languages also works offline.
export function warmGallery() {
	for (const shot of manifest) {
		const image = new Image();
		image.fetchPriority = "low";
		image.src = path(shot.file);
	}
}

export function Frame({
	screen,
	language,
	t,
	hero = false,
}: Locale & { screen: Screen; hero?: boolean }) {
	const shot = manifest.find((item) => item.screen === screen && item.language === language);
	if (!shot) throw new AppError("internal", `Missing screenshot ${screen} ${language}`);
	const { file, width, height, device } = shot;
	return (
		<div className={device}>
			{device === "desktop" && (
				<div className="chrome" aria-hidden="true">
					<i />
					<i />
					<i />
				</div>
			)}
			<div key={file} className="viewport">
				<img
					src={path(file)}
					alt={t(captions[screen][1])}
					width={width}
					height={height}
					loading={hero ? "eager" : "lazy"}
				/>
			</div>
		</div>
	);
}

export function Gallery(props: Locale) {
	const [active, setActive] = useState<Screen>("dashboard");
	const { t } = props;
	return (
		<section id="screens">
			<div className="wrap">
				<h2>{t(c.gallery)}</h2>
				<p className="intro">{t(c.fiction)}</p>
				<ul className="mb-5 flex flex-wrap gap-x-5 gap-y-2 text-sm">
					{c.galleryGuides.map(([label, path]) => (
						<li key={path.en}>
							<a className="text-brand-700 underline" href={`${repo}/blob/main/${t(path)}`}>
								{t(label)}
							</a>
						</li>
					))}
				</ul>
				<Tabs
					value={active}
					onChange={setActive}
					className="gallery"
					ariaLabel={t(c.gallery)}
					tabs={(Object.keys(screens) as Screen[]).map((screen) => ({
						value: screen,
						label: t(captions[screen][0]),
						content: (
							<figure>
								<figcaption>{t(captions[screen][1])}</figcaption>
								<Frame {...props} screen={screen} />
							</figure>
						),
					}))}
				/>
			</div>
		</section>
	);
}

export function Core(props: Locale) {
	const { t } = props;
	const [face, person, company, association, government, card, output] = c.diagram.map(t);
	return (
		<section id="concept">
			<div className="wrap core">
				<div>
					<h2>{t(c.core)}</h2>
					<p className="intro">{t(c.concept)}</p>
					<svg viewBox="0 0 410 230" role="img" aria-label={t(c.concept)} className="diagram">
						<title>{t(c.core)}</title>
						<g fill="none" stroke="#8baded" strokeWidth="1.5">
							<path d="M56 108H146 M146 41V175 M146 41H160 M146 108H160 M146 175H160 M250 41H345 M250 108H356 M250 175H345 M345 41V175" />
						</g>
						{[ScanFace, UserRound, FileOutput].map((Icon, i) => (
							<g key={[face, person, output][i]} transform={`translate(${[31, 102, 377][i]} 108)`}>
								<circle r="24" fill="#1e3a8a" />
								<Icon x="-13" y="-13" size={26} color="white" />
								<text y="47">{[face, person, output][i]}</text>
							</g>
						))}
						{[company, association, government].map((label, i) => (
							<g key={label} transform={`translate(0 ${41 + 67 * i})`}>
								<rect
									x="158"
									y="-20"
									width="94"
									height="40"
									rx="10"
									fill="#eff4ff"
									stroke="#bfd3fe"
								/>
								<text x="205" y="4">
									{label}
								</text>
								<rect x="273" y="-27" width="52" height="54" fill="white" />
								<Contact x="283" y="-23" color="#1e3a8a" size={32} strokeWidth={1.6} />
								<text x="299" y="23">
									{card}
								</text>
							</g>
						))}
					</svg>
				</div>
				<Frame {...props} screen="person" />
			</div>
		</section>
	);
}

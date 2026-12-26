import type { UiLanguage } from "../../src/shared/vocab.ts";
import { en } from "../../src/web/i18n/en.ts";
import { zhTW } from "../../src/web/i18n/zh-TW.ts";

interface Targets {
	person: string;
	organization: string;
	draft: string;
	confirmed: string;
}

export function screens(ids: Targets, width: number, language: UiLanguage) {
	const { nav, people } = language === "en" ? en : zhTW;
	const person = `/people/${ids.person}`;
	return (
		[
			["dashboard", "/", nav.dashboard],
			["capture", "/capture", nav.capture],
			["cards", "/cards", nav.cards],
			["draft", `/cards/${ids.draft}`, nav.cardDetail],
			["confirmed", `/cards/${ids.confirmed}`, nav.cardDetail],
			["people", "/people", nav.people],
			["person", person, nav.personDetail],
			["digital-card", person, people.digital],
			["editor", `${person}/edit`, people.edit],
			["organizations", "/organizations", nav.organizations],
			["organization", `/organizations/${ids.organization}`, nav.organizationDetail],
			["tags", "/tags", nav.tags],
			["review", "/review", nav.review],
			["search", "/search", nav.search],
			["me", "/me", nav.me],
			["export", "/export", nav.export],
			["print", "/print", nav.print],
			["settings", "/settings", nav.settings],
			["login", "/login", nav.login],
		] as const
	).map(([screen, route, title]) => ({
		screen,
		width,
		language,
		title,
		route,
		file: `${screen}-${width}-${language}.png`,
		fullPage: screen !== "digital-card",
	}));
}
export type Screen = ReturnType<typeof screens>[number];

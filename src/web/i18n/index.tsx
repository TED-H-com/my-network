import {
	createContext,
	type ReactNode,
	useCallback,
	useContext,
	useEffect,
	useMemo,
	useState,
} from "react";
import { UI_LANGUAGES, type UiLanguage } from "../../shared/vocab.ts";
import { en } from "./en.ts";
import { type TranslationCatalog, type TranslationKey, zhTW } from "./zh-TW.ts";

export { en } from "./en.ts";
export {
	formatDate,
	formatRelativeDay,
	gapAfter,
	gapBetween,
	joinSentences,
	timestamp,
} from "./format.ts";
export { type TranslationCatalog, type TranslationKey, zhTW } from "./zh-TW.ts";

const LANGUAGE_STORAGE_KEY = "my-network.language";

export type TranslationParams = Readonly<Record<string, string | number>>;
export type TranslateFn = (key: TranslationKey, params?: TranslationParams | undefined) => string;

const CATALOGS: Readonly<Record<UiLanguage, TranslationCatalog>> = {
	"zh-TW": zhTW,
	en,
};

function isUiLanguage(value: unknown): value is UiLanguage {
	return typeof value === "string" && (UI_LANGUAGES as readonly string[]).includes(value);
}

export function toHtmlLang(language: UiLanguage): string {
	return language === "zh-TW" ? "zh-Hant-TW" : "en";
}

export function languageOptions(t: TranslateFn, short = false) {
	return UI_LANGUAGES.map((value) => ({
		value,
		lang: toHtmlLang(value),
		label:
			value === "zh-TW"
				? t(short ? "nav.langShortZh" : "nav.langZhTw")
				: t(short ? "nav.langShortEn" : "nav.langEn"),
	}));
}

/**
 * Resolves the startup language: honours a stored preference first, otherwise inspects
 * `navigator.language` only to pick between `zh-TW` and `en`, defaulting to `zh-TW`.
 */
export function resolveInitialLanguage(
	stored: string | null | undefined,
	navigatorLanguage: string | undefined,
): UiLanguage {
	if (isUiLanguage(stored)) return stored;
	if (typeof navigatorLanguage === "string") {
		const normalized = navigatorLanguage.trim().toLowerCase();
		if (normalized === "en" || normalized.startsWith("en-")) return "en";
	}
	return "zh-TW";
}

export function interpolate(template: string, params?: TranslationParams | undefined): string {
	if (params === undefined) return template;
	return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (full, token: string) => {
		const replacement = params[token];
		return replacement === undefined ? full : String(replacement);
	});
}

function lookupKey(catalog: TranslationCatalog, key: TranslationKey): string {
	const segments = key.split(".");
	let current: unknown = catalog;
	for (const segment of segments) {
		if (typeof current !== "object" || current === null || !(segment in current)) {
			return key;
		}
		current = (current as Readonly<Record<string, unknown>>)[segment];
	}
	return typeof current === "string" ? current : key;
}

export function translate(
	language: UiLanguage,
	key: TranslationKey,
	params?: TranslationParams | undefined,
): string {
	const template = lookupKey(CATALOGS[language], key);
	return interpolate(template, params);
}

/** Editor rows use translated labels. User-entered names keep common.removeItem’s space. */
export function removeRowLabel(language: UiLanguage, label: string): string {
	const gap = language === "zh-TW" && !/^[A-Za-z0-9]/.test(label) ? "" : " ";
	return `${translate(language, "common.remove")}${gap}${label}`;
}

function readInitialBrowserLanguage(): UiLanguage {
	let stored: string | null = null;
	if (typeof window !== "undefined") {
		try {
			stored = window.localStorage.getItem(LANGUAGE_STORAGE_KEY);
		} catch {
			stored = null;
		}
	}
	const navLang = typeof navigator !== "undefined" ? navigator.language : undefined;
	return resolveInitialLanguage(stored, navLang);
}

export interface LanguageContextValue {
	readonly language: UiLanguage;
	readonly setLanguage: (next: UiLanguage) => void;
}

const LanguageContext = createContext<LanguageContextValue>({
	language: "zh-TW",
	setLanguage: () => {},
});

export interface LanguageProviderProps {
	readonly initialLanguage?: UiLanguage | undefined;
	readonly children: ReactNode;
}

export function LanguageProvider({ initialLanguage, children }: LanguageProviderProps) {
	const [language, setLanguageState] = useState<UiLanguage>(
		() => initialLanguage ?? readInitialBrowserLanguage(),
	);

	const setLanguage = useCallback((next: UiLanguage) => {
		setLanguageState(next);
		if (typeof window !== "undefined") {
			try {
				window.localStorage.setItem(LANGUAGE_STORAGE_KEY, next);
			} catch {
				// Storage may be disabled in restricted browsing modes; in-memory state still updates.
			}
		}
	}, []);

	useEffect(() => {
		if (typeof document !== "undefined") {
			document.documentElement.lang = toHtmlLang(language);
		}
	}, [language]);

	const value = useMemo<LanguageContextValue>(
		() => ({ language, setLanguage }),
		[language, setLanguage],
	);

	return <LanguageContext.Provider value={value}>{children}</LanguageContext.Provider>;
}

export function useLanguage(): LanguageContextValue {
	return useContext(LanguageContext);
}

export function useT(): TranslateFn {
	const { language } = useLanguage();
	return useCallback(
		(key: TranslationKey, params?: TranslationParams | undefined) =>
			translate(language, key, params),
		[language],
	);
}

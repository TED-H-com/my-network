export * from "./parse-vcard.ts";
export {
	addressBookName,
	type CardOptions,
	detectLocalLanguage,
	type ExtensionStyle,
	escapeVCardValue,
	foldVCardLine,
	heldTitles,
	identityVCard,
	isActiveContact,
	needsRolesSummary,
	relationshipFacts,
	rolesSummary,
	sideBySide,
	splitStructuredName,
	toVCards,
	type VCardOptions,
} from "./vcard-writer.ts";

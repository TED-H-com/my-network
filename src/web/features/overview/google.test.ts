import { expect, it } from "vitest";
import { googleValuesSchema } from "../../../shared/google.ts";
import { en, zhTW } from "../../i18n/index.tsx";
import { googleValue } from "./google.ts";

it.each([zhTW, en])("labels every visible People subfield in translation %#", ({ overview }) => {
	const keys = `displayName displayNameLastFirst unstructuredName familyName givenName middleName
		honorificPrefix honorificSuffix phoneticFullName phoneticFamilyName phoneticGivenName
		phoneticMiddleName phoneticHonorificPrefix phoneticHonorificSuffix value type formattedType
		startDate endDate current name phoneticName department title jobDescription symbol domain
		location costCenter fullTimeEquivalentMillipercent canonicalForm formattedValue poBox
		streetAddress extendedAddress city region postalCode country countryCode contentType`;
	for (const key of keys.split(/\s+/)) {
		expect(overview.googleParts, key).toHaveProperty(key, expect.stringMatching(/\S/));
	}
});
it.each([
	[
		"en",
		"February 29, 2024",
		"February 29",
		"Current role · No",
		"Full-time equivalent · 80.125%",
		"Will remove",
	],
	["zh-TW", "2024年2月29日", "2月29日", "現職 · 否", "工時占全職比例 · 80.125%", "將移除"],
] as const)(
	"renders dates, booleans, percentages and unknown details in %s",
	(language, start, end, current, percentage, marker) => {
		const { organization } = googleValuesSchema.parse({
			organization: {
				entries: [],
				removed: [
					{
						startDate: { year: 2024, month: 2, day: 29 },
						endDate: { month: 2, day: 29 },
						current: false,
						fullTimeEquivalentMillipercent: 80125,
						custom: "Extra",
					},
				],
			},
		});
		if (!organization) throw new Error("Expected an organization");
		const card = googleValue(organization, language);
		for (const text of [marker, start, end, current, percentage, "custom · Extra"])
			expect(card).toContain(text);
		expect(
			googleValue(
				{ entries: [{ current: true, startDate: { day: 7 }, endDate: { year: 2025, month: 2 } }] },
				language,
			),
		).toBe(
			language === "en"
				? "Current role · Yes\nStart date · Day 7\nEnd date · February 2025"
				: "現職 · 是\n開始日期 · 7 日\n結束日期 · 2025年2月",
		);
	},
);

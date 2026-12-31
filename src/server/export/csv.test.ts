import { expect, it } from "vitest";
import { contact, person, role, title } from "../../../test/helpers/person-detail.ts";
import { bilingual } from "../../shared/bilingual.ts";
import { CSV_HEADERS, neutralizeFormulaInjection, toCsv, toGoogleCsv } from "./csv.ts";

// Read real records, including quoted line breaks and doubled quotes.
function records(csv: string) {
	expect(Buffer.from(csv).subarray(0, 3)).toEqual(Buffer.from([239, 187, 191]));
	expect(csv.endsWith("\r\n")).toBe(true);
	const rows: string[][] = [];
	let row: string[] = [];
	let quoted = false;
	let value = "";
	for (let i = 1; i < csv.length; i++) {
		const ch = csv[i];
		if (ch === '"') {
			if (quoted && csv[i + 1] === '"') {
				value += '"';
				i++;
			} else quoted = !quoted;
		} else if (!quoted && (ch === "," || ch === "\r")) {
			row.push(value);
			value = "";
			if (ch === "\r") {
				expect(csv[++i]).toBe("\n");
				rows.push(row);
				row = [];
			}
		} else {
			if (!quoted && ch === "\n") throw new Error("Bare LF outside quotes");
			value += ch;
		}
	}
	expect(quoted).toBe(false);
	const headers = rows.shift() ?? [];
	return rows.map((fields) => {
		expect(fields).toHaveLength(headers.length);
		return Object.fromEntries(headers.map((key, i) => [key, fields[i]]));
	});
}

const taiwan = "台北市信義區信義路五段7號89樓";
const japan = "〒100-0005 東京都千代田区丸の内一丁目９番１号";
const latin = ' 89F, "Tower"\r\nTaipei ';
const mobile = "+886 912 345 678";
const sample = person({
	reading: "Wang Da Ming",
	nickname: "Dave",
	note: 'Met "in person",\non Tuesday',
	lastContactedDate: "2026-01-02",
	nextFollowupDate: "2026-05-06",
	nextFollowupNote: "Invite",
	tags: [{ name: "Demo", id: "tag", category: "custom", source: "user" }],
	contacts: [
		contact("mobile", mobile, { identityId: null }),
		contact("wechat", "sample", { identityId: null }),
	],
	identities: [
		role({
			id: "past",
			isCurrent: false,
			isPrimary: false,
			organization: {
				id: "org2",
				kind: "academic",
				name: bilingual("範例大學", "Example University"),
			},
			titles: [title("教授", "Professor")],
			contacts: [
				contact("address", japan, { identityId: "past" }),
				contact("email", "old@example.test", { identityId: "past" }),
			],
		}),
		role({
			note: "Research",
			titles: [
				title("助理", "Assistant", false),
				title("經理", "Manager"),
				title("顧問", "Advisor"),
			],
			contacts: [
				contact("phone", "02 12345678", {
					normalized: "+886212345678",
					extension: "42",
					label: "Direct",
				}),
				contact("fax", "12345678"),
				contact("email", "Me@example.test"),
				contact("address", taiwan, { valueLatin: latin, label: "Office" }),
				contact("website", "https://example.test"),
				contact("line", "@demo"),
			],
		}),
	],
});

it("writes all columns per identity and places personal contacts on a separate row once", () => {
	const csv = toCsv([sample]);
	expect(csv).toContain('"Met ""in person"",\non Tuesday');
	const rows = records(csv);
	expect(rows).toHaveLength(3);
	expect(rows[0]).toMatchObject({
		is_current: "false",
		is_primary: "false",
		address_local: japan,
		mobile_phones: "",
		emails: "old@example.test",
	});
	expect(rows[1]).toEqual({
		person_id: sample.id,
		title_order: "PCC",
		contact_metadata: JSON.stringify([
			{ kind: "phone", label: "Direct", extension: "42", value: "02 12345678" },
			{ kind: "fax" },
			{ kind: "email" },
			{ kind: "address", label: "Office" },
			{ kind: "website" },
			{ kind: "line" },
		]),
		tag_categories: "custom",
		name_local: "王大明",
		name_latin: "David Wang",
		reading: "Wang Da Ming",
		nickname: "Dave",
		organization_local: "範例科技",
		organization_latin: "Example Co.",
		organization_kind: "company",
		department_local: "研發",
		department_latin: "R&D",
		titles_local: "經理 / 顧問",
		past_titles_local: "助理",
		titles_latin: "Manager / Advisor",
		past_titles_latin: "Assistant",
		start_date: "",
		end_date: "",
		role_note: "Research",
		is_primary: "true",
		is_current: "true",
		mobile_phones: "",
		office_phones: "+886212345678 x42",
		fax: "12345678",
		emails: "Me@example.test",
		address_local: taiwan,
		address_latin: latin,
		websites: "https://example.test",
		other_contacts: "line:@demo",
		tags: "Demo",
		last_contacted: "2026-01-02",
		next_followup: "2026-05-06",
		note: sample.note,
		followup_note: "Invite",
	});
	expect(rows[2]).toEqual({
		...rows[1],
		title_order: "",
		contact_metadata: JSON.stringify([{ kind: "mobile" }, { kind: "wechat" }]),
		organization_local: "",
		organization_latin: "",
		organization_kind: "",
		department_local: "",
		department_latin: "",
		titles_local: "",
		titles_latin: "",
		past_titles_local: "",
		past_titles_latin: "",
		is_primary: "",
		is_current: "",
		role_note: "",
		mobile_phones: mobile,
		office_phones: "",
		fax: "",
		emails: "",
		address_local: "",
		address_latin: "",
		websites: "",
		other_contacts: "wechat:sample",
	});
});
it.each(["local", "latin"] as const)(
	"preserves both full addresses and every title with %s first",
	(prefer) => {
		const rows = records(toGoogleCsv([sample, person()], { prefer, language: "en" }));
		expect(rows).toHaveLength(2);
		const [row, empty] = rows;
		const local = prefer === "local";
		expect(row).toMatchObject({
			// One name field holds both scripts, so neither is hidden and either finds the contact.
			"First Name": local ? "王大明 David Wang" : "David Wang 王大明",
			"Middle Name": "",
			"Last Name": "",
			"Phonetic Last Name": "Wang Da Ming",
			Nickname: "Dave",
			"File As": local ? "王大明 David Wang" : "David Wang 王大明",
			"Organization Name": local ? "範例科技 Example Co." : "Example Co. 範例科技",
			"Organization Department": local ? "研發 R&D" : "R&D 研發",
			"Organization Title": local ? "經理 Manager / 顧問 Advisor" : "Manager 經理 / Advisor 顧問",
			Labels: "Demo",
			"E-mail 1 - Label": "Work",
			"E-mail 1 - Value": "Me@example.test",

			"Phone 1 - Label": "Direct",
			// Written as a pause, the form Google hands to the dialler.
			"Phone 1 - Value": "+886212345678,42",
			"Phone 2 - Label": "Work Fax",
			"Phone 3 - Value": mobile,
			"Address 1 - Label": "Office",
			"Website 1 - Label": "Work",
			"Website 1 - Value": "https://example.test",
		});
		expect(row?.["E-mail 2 - Value"]).toBeUndefined();
		expect(row?.["Address 3 - Street"]).toBeUndefined();
		const addresses = local ? [taiwan, latin] : [latin, taiwan];
		addresses.forEach((address, i) => {
			const key = `Address ${i + 1} - `;
			for (const field of ["Street", "Formatted"])
				expect(Buffer.from(row?.[key + field] ?? "")).toEqual(Buffer.from(address));
			for (const field of [
				"City",
				"Region",
				"Postal Code",
				"Country",
				"PO Box",
				"Extended Address",
			])
				expect(row?.[key + field]).toBe("");
		});
		expect(empty).toMatchObject({
			"Organization Name": "",
			"Address 2 - Street": "",
			"Website 1 - Value": "",
			"Phone 3 - Label": "",
		});
		for (const fact of [
			sample.note,
			"Primary identity: 範例科技 / Example Co. — 研發 / R&D",
			"研發 / R&D",
			"經理 / Manager",
			"顧問 / Advisor",
			"Past title: 助理 / Assistant",
			"Past identity: 範例大學 / Example University",
			"教授 / Professor",
			"Research",
			"line: @demo",
			"wechat: sample",
			"Invite",
		])
			expect(row?.Notes).toContain(fact);
	},
);
it("prefixes formula cells in both exports while leaving plain international numbers usable", () => {
	for (const attack of [
		'=HYPERLINK("https://example.test","Go")',
		"+cmd|'/C x'!A0",
		"-1",
		"@SUM(A1)",
		"\tfoo",
		"\rfoo",
		"+1+1",
		"+12345678; +cmd|x",
	]) {
		expect(neutralizeFormulaInjection(attack)).toBe(`'${attack}`);
		const p = person({
			nickname: attack,
			contacts: [contact("phone", attack, { identityId: null })],
		});
		expect(records(toCsv([p]))[0]).toMatchObject({
			nickname: `'${attack}`,
			office_phones: attack.includes("; ") ? JSON.stringify([attack]) : `'${attack}`,
		});
		expect(records(toGoogleCsv([p], { prefer: "local" }))[0]).toMatchObject({
			Nickname: `'${attack}`,
			"Phone 1 - Value": `'${attack}`,
		});
	}
	for (const value of [mobile, "+886212345678 x42", "+886212345678,42", `${mobile}; +12345678901`])
		expect(neutralizeFormulaInjection(value)).toBe(value);
});
it("writes just headers for empty inputs and keeps a person without a role", () => {
	expect(toCsv([])).toBe(`\uFEFF${CSV_HEADERS.join(",")}\r\n`);
	expect(records(toGoogleCsv([], { prefer: "latin" }))).toEqual([]);
	const p = person({ contacts: [contact("email", "personal@example.test", { identityId: null })] });
	expect(records(toCsv([p]))).toMatchObject([
		{
			name_local: "王大明",
			is_primary: "",
			organization_local: "",
			emails: "personal@example.test",
		},
	]);
	expect(records(toGoogleCsv([p], { prefer: "latin" }))).toMatchObject([
		{ "E-mail 1 - Label": "Home", "E-mail 1 - Value": "personal@example.test" },
	]);
});

it("writes the native header in contract order and preserves missing sides within paired lists", () => {
	expect(CSV_HEADERS.join(",")).toBe(
		"person_id,name_local,name_latin,reading,nickname,organization_local,organization_latin,organization_kind,department_local,department_latin,titles_local,titles_latin,past_titles_local,past_titles_latin,is_primary,is_current,start_date,end_date,role_note,mobile_phones,office_phones,fax,emails,address_local,address_latin,websites,other_contacts,tags,last_contacted,next_followup,followup_note,note,title_order,contact_metadata,tag_categories",
	);
	const [row] = records(
		toCsv([
			person({
				identities: [
					role({
						titles: [
							title("經理", "Manager"),
							title("", "Advisor"),
							title("顧問", ""),
							title("", "Lead", false),
						],
						contacts: [
							contact("address", "台北; 樓"),
							contact("address", "", { valueLatin: "Main St" }),
						],
					}),
				],
			}),
		]),
	);
	expect(row?.titles_local).toBe("經理 / — / 顧問");
	expect(row?.titles_latin).toBe("Manager / Advisor / —");
	expect(row?.past_titles_local).toBe("");
	expect(row?.past_titles_latin).toBe("Lead");
	expect(row?.address_local).toBe("台北; 樓 ::: —");
	expect(row?.address_latin).toBe("— ::: Main St");
});

it("keeps retired details in native metadata and excludes them and ended roles’ details in Google", () => {
	const p = person({
		identities: [
			role({ contacts: [contact("email", "retired@work.test", { status: "retired" })] }),
			role({
				id: "past",
				isPrimary: false,
				isCurrent: false,
				contacts: [contact("phone", "5512345", { identityId: "past" })],
			}),
		],
		contacts: [contact("line", "@retired", { identityId: null, status: "retired" })],
	});
	const native = toCsv([p]);
	const google = toGoogleCsv([p], { prefer: "latin", language: "en" });
	expect(records(native)).toMatchObject([
		{ emails: "", contact_metadata: expect.stringContaining("retired@work.test") },
		{ office_phones: "5512345" },
		{ other_contacts: "", contact_metadata: expect.stringContaining("@retired") },
	]);
	expect(native.includes("5512345")).toBe(true);
	expect(google.includes("retired")).toBe(false);
	expect(google.includes("5512345")).toBe(false);
	expect(google.includes("Past identity:")).toBe(true);
});

it.each(["zh-TW", "en"] as const)(
	"maps the same Google CSV values to People fields in %s",
	async (language) => {
		const { googlePerson } = await import("../google/mapping.ts");
		const { fields, labels } = googlePerson(sample, language);
		const [row] = records(
			toGoogleCsv([sample], { language, prefer: language === "en" ? "latin" : "local" }),
		);
		expect(fields.names[0]).toMatchObject({
			givenName: row?.["First Name"],
			familyName: row?.["Last Name"],
			phoneticFamilyName: row?.["Phonetic Last Name"],
		});
		expect(fields.organizations[0]).toEqual({
			name: row?.["Organization Name"],
			title: row?.["Organization Title"],
			department: row?.["Organization Department"],
		});
		expect(fields.biographies[0]?.value).toBe(row?.Notes);
		expect(labels.join(" ::: ")).toBe(row?.Labels);
		for (const [i, a] of fields.addresses.entries())
			expect(a).toMatchObject({
				formattedValue: row?.[`Address ${i + 1} - Formatted`],
				streetAddress: row?.[`Address ${i + 1} - Street`],
			});
		for (const [i, p] of fields.phoneNumbers.entries())
			expect(p).toEqual({
				type: row?.[`Phone ${i + 1} - Label`],
				value: row?.[`Phone ${i + 1} - Value`],
			});
		expect(JSON.stringify(fields)).not.toContain("X-MYNETWORK-METADATA");
		expect(fields).not.toHaveProperty("birthdays");
	},
);

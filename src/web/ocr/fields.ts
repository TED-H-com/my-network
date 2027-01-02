import { hasNonLatinScript } from "../../shared/bilingual.ts";
import { emptyDraft } from "../../shared/extraction.ts";
import { newRole } from "../features/cards/model.ts";

export type Fields = Partial<
	Record<
		| "name"
		| "nameLatin"
		| "company"
		| "companyLatin"
		| "title"
		| "phone"
		| "email"
		| "address"
		| "website"
		| "note",
		string
	>
>;

const org =
	/公司|企業|科技|商行|大學|學院|協會|事務所|財團法人|基金會|研究院|医院|醫院|大学|协会|\b(?:ltd|inc|llc|corp|corporation|company|co\.|group|university|studio|limited|labs|associates|technologies|solutions)\b/i;
const title =
	/總監|經理|理事長|總裁|董事|顧問|工程師|設計師|代表|業務|主任|執行長|創辦人|負責人|律师|律師|教授|醫師|总监|经理|工程师|\b(?:president|director|manager|engineer|designer|owner|founder|partner|sales|consultant|professor|architect|specialist|VP|CEO|CFO|CTO|COO|officer)\b/i;
const address =
	/[縣市区區郡].*[街路段巷號号]|\d+ .+\b(?:street|st|road|rd|avenue|ave|boulevard|blvd|drive|dr|lane|ln|way)\b/i;
const han = /[\p{Script=Han}]/u;

// Suggestions only. Keep the original OCR text available for checking and copying.
export function printedFields(text: string): Fields {
	const fields: Fields = {};
	const lines = text
		.normalize("NFKC")
		.split(/\r?\n/)
		.map((line) =>
			line
				.trim()
				.replace(/(?<=\p{Script=Han})\s+(?=\p{Script=Han})/gu, "")
				.replace(/\s*@\s*/g, "@"),
		)
		.filter(Boolean);
	for (const line of lines) {
		const email = line.match(/[\w.+%-]+@[\w.-]+\.[a-z]{2,24}/i)?.[0];
		if (email) fields.email ??= email;
		const rest = email ? line.replace(email, "") : line;
		const website = rest.match(/(?:https?:\/\/|www\.)[^\s<>]+/i)?.[0];
		if (website) fields.website ??= website;
		const number = rest.match(
			/(?:\+|\()?[0-9][\d ()–.-]{5,}\d(?:\s*(?:#|ext\.?|分機)\s*\d+)?/i,
		)?.[0];
		if (
			number &&
			number.replace(/\D/g, "").length >= 7 &&
			!/fax|傳真|統編|統一編號|tax id/i.test(rest)
		)
			fields.phone ??= number;
		if (email || website || number) continue;
		if (address.test(line)) {
			fields.address ??= line;
			continue;
		}
		if (org.test(line)) {
			fields[han.test(line) ? "company" : "companyLatin"] ??= line;
			continue;
		}
		if (title.test(line)) {
			fields.title ??= line;
			continue;
		}
		const name = line.replace(/^(姓名|Name)\s*:\s*/i, "");
		const match = name.match(/^([\p{Script=Han}]{2,4})\s*(.*)$/u);
		const latin = match?.[2] ?? name;
		if (match?.[1] && !han.test(latin)) fields.name ??= match[1];
		if (
			/^[\p{Script=Latin}][\p{Script=Latin}.'’-]*(?: +[\p{Script=Latin}][\p{Script=Latin}.'’-]*){1,3}$/u.test(
				latin,
			)
		)
			fields.nameLatin ??= latin;
	}
	return fields;
}

export function readingFromPrint(text: string) {
	const fields = printedFields(text);
	const draft = emptyDraft();
	draft.person.name = { local: fields.name ?? "", latin: fields.nameLatin ?? "" };
	if (fields.company || fields.companyLatin || fields.title) {
		const role = newRole(true);
		role.organization = { local: fields.company ?? "", latin: fields.companyLatin ?? "" };
		const title = fields.title;
		if (title)
			role.titles = [
				hasNonLatinScript(title) ? { local: title, latin: "" } : { local: "", latin: title },
			];
		draft.identities.push(role);
	}
	for (const kind of ["phone", "email", "address", "website"] as const) {
		const field = fields[kind];
		if (!field) continue;
		const latin = kind === "address" && !hasNonLatinScript(field);
		draft.sharedContacts.push({
			kind,
			label: "",
			value: latin ? "" : field,
			valueLatin: latin ? field : "",
			extension: "",
		});
	}
	return draft;
}

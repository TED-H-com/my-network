import { pipeline } from "node:stream/promises";
import { Argument, type Command, Option } from "commander";
import type { AppContext } from "../../server/context.ts";
import { exportContacts } from "../../server/domain/exports.ts";
import { listTags } from "../../server/domain/tags.ts";
import { exportSelection } from "../../server/entity-ids.ts";
import {
	exportQuerySchema,
	googleCsvQuerySchema,
	PEOPLE_SORTS,
	vCardExportQuerySchema,
} from "../../shared/api.ts";
import { matchKey } from "../../shared/bilingual.ts";
import { badRequest, notFound } from "../../shared/errors.ts";
import { ORG_KINDS } from "../../shared/vocab.ts";
import { dataOption, type Installation, warn, withRuntime } from "../common.ts";
import { type OutputOptions, outputOptions, writeOutput } from "../output.ts";

type Format = "vcf" | "csv" | "google-csv" | "json";
type Options = Installation &
	OutputOptions & {
		query?: string;
		tag?: string[];
		tagIds?: string;
		organization?: string;
		vcard?: string;
		photos?: boolean;
		prefer?: string;
		audience?: string;
		layout?: string;
		extension?: string;
	};

async function selection(
	ctx: AppContext,
	format: Format,
	options: Options,
): Promise<Parameters<typeof exportContacts>[1]> {
	const {
		tag,
		tagIds,
		query,
		organization,
		vcard,
		photos,
		prefer,
		audience,
		layout,
		extension,
		...filters
	} = options;
	const ids = exportQuerySchema.shape.tagIds.parse(tagIds);
	if (tag) {
		const tags = await listTags(ctx.db);
		for (const name of tag) {
			const matches = tags.filter((t) => matchKey(t.name) === matchKey(name));
			const [match] = matches;
			if (!match) throw notFound("Tag", name);
			if (matches.length > 1)
				throw badRequest(
					`Multiple tags named ${name}. Use --tag-ids with one of ${matches.map((t) => `${t.category} ${t.id}`).join(", ")}.`,
				);
			ids.push(match.id);
		}
	}
	const values = {
		...filters,
		q: query,
		tagIds: [...new Set(ids)],
		organizationId: organization,
		prefer,
	};
	if (format === "vcf")
		return {
			format,
			query: vCardExportQuerySchema.parse({
				...values,
				version: vcard,
				photos: photos ? "1" : "0",
				audience,
				layout,
				extension,
			}),
		};
	if (vcard || photos || audience || layout || extension)
		throw badRequest("Use vCard options only with export vcf.");
	if (format === "google-csv")
		return { format: "google", query: googleCsvQuerySchema.parse(values) };
	if (prefer) throw badRequest("--prefer requires vcf or google-csv.");
	return { format, query: exportQuerySchema.parse(values) };
}

// An ID list is a filter, as on the HTTP routes: say what it left out instead of failing.
function leftOut(missing: number, listed: number) {
	const ids = `${missing} of ${listed} listed ${listed === 1 ? "ID" : "IDs"}`;
	return `${ids} matched no contact to export and ${missing === 1 ? "was" : "were"} left out (unknown, merged, deleted, or excluded by --status or --self).`;
}

export function exportCommand(program: Command) {
	const command = program
		.command("export")
		.description("export all matching contacts to a private file")
		.addArgument(
			new Argument("<format>", "file format").choices(["vcf", "csv", "google-csv", "json"]),
		)
		.addOption(dataOption());
	outputOptions(command, "contacts.<extension>")
		.option(
			"--query <words>",
			"require every space-separated word (up to 200 characters after trimming)",
		)
		.option(
			"--any <groups>",
			'comma-separated groups of alternatives, e.g. "台北|Taipei,CEO|董事長"',
		)
		.option(
			"--tag <name>",
			"require this tag (repeat for all)",
			(value: string, prev: string[] = []) => [...prev, value],
		)
		.option("--tag-ids <ids>", "comma-separated tag IDs")
		.option("--organization <id>", "organization ID")
		.option("--org-kinds <kinds>", `comma-separated kinds from ${ORG_KINDS.join(", ")}`)
		.option("--status <state>", "active (default) or archived")
		.option("--self <mode>", "exclude (default), include or only your own profile")
		.option("--followup <mode>", "any (default), due or scheduled")
		.option("--face <mode>", "any (default), with or without faces")
		.option("--received-from <date>", "card received on or after YYYY-MM-DD")
		.option("--received-to <date>", "card received on or before YYYY-MM-DD")
		.option("--contacted-from <date>", "last contact on or after YYYY-MM-DD")
		.option("--contacted-to <date>", "last contact on or before YYYY-MM-DD")
		.option("--not-contacted-since <date>", "no contact since YYYY-MM-DD")
		.addOption(new Option("--sort <order>", "sort matches").choices(PEOPLE_SORTS))
		.option(
			"--ids <ids>",
			"comma-separated person IDs in order (only status and self still filter; IDs that match no contact are left out)",
		)
		.option("--limit <n>", "API page size (1-200), exports still include all pages")
		.option("--cursor <offset>", "API page offset, exports still include all pages")
		.option("--vcard <version>", "vCard 3.0 (default) or 4.0")
		.option("--photos", "embed portraits in vCards")
		.option("--audience <who>", "vCard fields for owner (default) or public")
		.option("--layout <unit>", "one vCard per person (default) or identity")
		.option("--extension <style>", "vCard phone extensions as label (default), pause or android")
		.option("--prefer <script>", "prefer local or latin text for vcf or google-csv")
		.action(async (format: Format, options: Options) => {
			await withRuntime(options, async (ctx) => {
				const request = await selection(ctx, format, options);
				const listed = request.query.ids && new Set(request.query.ids).size;
				request.query = exportSelection(request.query);
				const ext = format === "google-csv" ? "csv" : format;
				const tally = { people: 0 };
				await writeOutput(options, `contacts.${ext}`, (stream) =>
					pipeline(exportContacts(ctx, request, tally), stream),
				);
				if (listed && tally.people < listed) warn(leftOut(listed - tally.people, listed));
			});
		});
}

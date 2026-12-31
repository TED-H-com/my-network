import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
	aiUsageQuerySchema,
	askRequestSchema,
	organizationsQuerySchema,
	peopleQuerySchema,
	roleBaseSchema,
	roleUndoSchema,
	tagSaveSchema,
} from "../../shared/api.ts";
import { followupEditSchema, personEditSchema } from "../../shared/edit.ts";
import { AppError, toErrorBody } from "../../shared/errors.ts";
import { isId, isIsoDate, localDate, newId } from "../../shared/ids.ts";
import type { TokenScope } from "../auth/tokens.ts";
import type { AppContext } from "../context.ts";
import { readTransaction } from "../db/util.ts";
import { getAiUsage } from "../domain/ai-usage.ts";
import { askPeople } from "../domain/ask.ts";
import { cardLookupSchema, lookupCards } from "../domain/card-lookup.ts";
import { getDashboard } from "../domain/dashboard.ts";
import { mergeIdentities, undoMergeIdentities } from "../domain/merge.ts";
import { getOrganization, listOrganizations } from "../domain/organizations.ts";
import {
	listPeople,
	markContacted,
	preferredScript,
	readPersonSnapshot,
} from "../domain/people.ts";
import { listTags, tagPeople } from "../domain/tags.ts";
import { googleStatus, receiveNotes } from "../google/jobs.ts";
import { toAppError } from "../http/errors.ts";
import { appVersion } from "../version.ts";
import { createContact, newContactSchema, updateContact } from "./tools/edits.ts";
import {
	contactDetail,
	DEFAULT_LIMIT,
	dashboardView,
	MAX_LIMIT,
	organizationDetail,
	pageOf,
	peoplePage,
} from "./tools/views.ts";

interface Access {
	scope: TokenScope;
	actor: string;
}

const scripts =
	"Keep names and details as printed, Chinese and Latin side by side. Do not translate.";
const id = z.string().refine(isId, "Expected a UUIDv7 id");
const date = z.string().refine(isIsoDate, "Expected a date in YYYY-MM-DD form");
const page = {
	limit: z.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
	cursor: peopleQuerySchema.shape.cursor,
};

// Reuse the interpreted filters on later pages without resending the question to the provider.
const searchFilters = peopleQuerySchema.omit({
	status: true,
	from: true,
	self: true,
	cursor: true,
	limit: true,
});

function result(value: unknown): CallToolResult {
	return { content: [{ type: "text", text: JSON.stringify(value) }] };
}

/** Both scopes list every tool. Each call checks the authority of this connection before running. */
export function createMcpServer(ctx: AppContext, { scope, actor }: Access): McpServer {
	const server = new McpServer({ name: "mynetwork", version: appVersion() });

	function tool<S extends z.ZodRawShape>(
		name: string,
		required: TokenScope,
		description: string,
		inputSchema: z.ZodObject<S, z.core.$strict>,
		run: (input: z.output<typeof inputSchema>, signal: AbortSignal) => Promise<unknown>,
	) {
		server.registerTool<never, typeof inputSchema>(
			name,
			{
				description: [description, required === "write" ? "Requires write scope." : "", scripts]
					.filter(Boolean)
					.join(" "),
				inputSchema,
				annotations: { readOnlyHint: required === "read", openWorldHint: name === "ask_contacts" },
			},
			async (input, { signal }) => {
				try {
					if (required === "write" && scope !== "write")
						throw new AppError(
							"forbidden",
							"This token can only read. This tool requires write scope.",
						);
					signal.throwIfAborted();
					return result(await run(input, signal));
				} catch (error) {
					if (signal.aborted) throw error;
					const failure = toAppError(error);
					if (failure.code === "internal")
						ctx.log.error("MCP tool failed", { name, error: failure });
					return { ...result(toErrorBody(failure)), isError: true };
				}
			},
		);
	}

	tool(
		"search_contacts",
		"read",
		"Find contacts by keywords in names, organisations, titles, phones, emails and notes in either script. Every whitespace-separated word in query (up to 200 characters after trimming) and all supplied tags must match.",
		z.strictObject({
			query: peopleQuerySchema.shape.q.removeDefault().optional(),
			filters: searchFilters
				.optional()
				.describe("The query returned by ask_contacts, to continue the same search locally"),
			tags: z.array(id).max(MAX_LIMIT).optional().describe("Tag ids from list_tags"),
			organization: id.optional().describe("Organisation id from list_organizations"),
			followup: z.enum(["due", "scheduled"]).optional(),
			sort: peopleQuerySchema.shape.sort.removeDefault().optional(),
			...page,
		}),
		async ({ query, tags, organization, filters, ...options }) => {
			const search = peopleQuerySchema.parse({
				...filters,
				q: query ?? filters?.q,
				tagIds: tags ?? filters?.tagIds,
				organizationId: organization ?? filters?.organizationId,
				...options,
			});
			return peoplePage(await listPeople(ctx, search));
		},
	);

	tool(
		"search_cards",
		"read",
		"Find cards including unlinked drafts, without image bytes. All inputs are optional. Use query (up to 200 characters after trimming), status (active excludes archived cards and is the default, or choose draft, confirmed or archived), and a contact ID for contact. Set limit (1–50, default 20) and pass nextCursor as cursor for the next page.",
		cardLookupSchema.strict().extend({ limit: page.limit }),
		async (input) => lookupCards(ctx.db, input),
	);

	tool(
		"get_contact",
		"read",
		"Read a person, current and past roles and titles, contact details, tags, notes, card introductions and follow-up. For a role's next page, pass roleId and that role's nextCursor as cursor.",
		z.strictObject({ id, roleId: id.optional(), ...page }),
		async (input) => contactDetail(await readPersonSnapshot(ctx.db, input.id), input),
	);

	tool(
		"list_organizations",
		"read",
		"List organisations by keyword or kind, with member counts.",
		z.strictObject({
			query: organizationsQuerySchema.shape.q,
			kind: organizationsQuerySchema.shape.kind,
			sort: organizationsQuerySchema.shape.sort,
			...page,
		}),
		async ({ query, ...options }) => {
			const filters = organizationsQuerySchema.parse({ q: query, ...options });
			const { items, total, nextCursor } = await listOrganizations(
				ctx.db,
				filters,
				await preferredScript(ctx.db),
			);
			return {
				items: items.map(({ id, name, kind, website, personCount }) => ({
					id,
					name,
					kind,
					website,
					personCount,
				})),
				total,
				nextCursor,
			};
		},
	);

	tool(
		"get_organization",
		"read",
		"Read an organisation and its members with their current and past roles.",
		z.strictObject({ id, ...page }),
		async (input) => {
			const org = await readTransaction(ctx.db, (tx) => getOrganization(tx, input.id));
			return organizationDetail(org, input);
		},
	);

	tool(
		"list_tags",
		"read",
		"List tags with their ids, categories and contact counts.",
		z.strictObject(page),
		async (input) => pageOf(await listTags(ctx.db), input),
	);

	tool(
		"get_google_sync_status",
		"read",
		"Google Contacts connection, send selection, last send and receive, pending import count and time, open questions and stopped count. 查詢 Google 聯絡人同步狀態、待匯入筆數與預覽時間及停止傳送人數。",
		z.strictObject({}),
		async () => {
			const status = await googleStatus(ctx);
			const notes = status.lastReceive ? receiveNotes(status.lastReceive, ctx.config.timeZone) : [];
			return notes.length ? { ...status, receiveNotes: notes } : status;
		},
	);
	tool(
		"get_ai_usage",
		"read",
		"Show AI calls, tokens, limits and usage by purpose and model for a month (YYYY-MM, default current).",
		aiUsageQuerySchema,
		async (input) => getAiUsage(ctx, input.month, scope),
	);

	tool(
		"get_dashboard",
		"read",
		"Show counts, due and upcoming follow-ups, open question counts by kind and recent contacts.",
		z.strictObject({}),
		async () => dashboardView(await getDashboard(ctx)),
	);

	tool(
		"ask_contacts",
		"write",
		"Find contacts from a question (up to 500 UTF-16 units after trimming). This bills the configured AI provider. It receives the question, up to 200 tag names, the reply language, today’s date and date ranges for the current and previous week, month and year, without contact records. The question and tags may contain personal information. If AI finds neither search intent nor filters, every word must match. This fallback refuses questions over 200 UTF-16 units. Ask a shorter question. An oversized interpretation fails in full (8 groups, 8 alternatives per group, 50 tag filters, 60 units per keyword, 300 per summary). For more pages without another AI call, use search_contacts with the returned query as filters and people.nextCursor as cursor.",
		z.strictObject({ question: askRequestSchema.shape.question, limit: page.limit }),
		async (input, signal) => {
			const answer = await askPeople(ctx, input, { signal });
			return {
				query: searchFilters.parse(answer.query),
				understood: answer.understood,
				fallback: answer.fallback,
				people: peoplePage(answer.people),
			};
		},
	);

	tool(
		"merge_roles",
		"write",
		"Merge two roles of one contact after owner confirmation. Use role ids and updatedAt as baseUpdatedAt from get_contact. The kept role retains its organization. Any organizationMerge returned is a separate option.",
		roleBaseSchema.extend({ personId: id, keptId: id, mergedId: id }),
		async ({ personId, keptId, mergedId, baseUpdatedAt }) =>
			mergeIdentities(ctx, personId, keptId, mergedId, actor, baseUpdatedAt),
	);

	tool(
		"undo_merge_roles",
		"write",
		"Undo a role merge using mergedId and mergeId from merge_roles and the contact’s current updatedAt as baseUpdatedAt. Requires room for one more role and an unchanged merged role.",
		roleUndoSchema.extend({ personId: id, mergedId: id }),
		async ({ personId, mergedId, baseUpdatedAt, mergeId }) =>
			undoMergeIdentities(ctx, personId, mergedId, actor, baseUpdatedAt, mergeId),
	);

	tool(
		"log_contact",
		"write",
		"Record when the owner was in touch. Omit date for today in the installation's time zone.",
		z.strictObject({ personId: id, date: date.optional() }),
		async ({ personId, date }) => {
			const person = await markContacted(ctx, personId, date ?? null, actor);
			ctx.events.publish({ type: "person", personId: person.id });
			return { id: person.id, lastContactedDate: person.lastContactedDate };
		},
	);

	tool(
		"set_followup",
		"write",
		"Set the follow-up date or pass null to clear it. Omit note to keep the current note, pass an empty string to clear it, or supply new text to replace it.",
		followupEditSchema.extend({ personId: id }),
		async ({ personId, date, note }) => {
			const person = await updateContact(ctx, personId, actor, (edit) => {
				edit.nextFollowupDate = date;
				if (note !== undefined) edit.nextFollowupNote = note;
			});
			ctx.events.publish({ type: "person", personId: person.id });
			return {
				id: person.id,
				nextFollowupDate: person.nextFollowupDate,
				nextFollowupNote: person.nextFollowupNote,
			};
		},
	);

	tool(
		"append_note",
		"write",
		"Append a paragraph dated today in the installation's time zone, keeping the existing note.",
		z.strictObject({ personId: id, text: personEditSchema.shape.note.trim().min(1) }),
		async ({ personId, text }) => {
			const paragraph = `[${localDate(ctx.config.timeZone, ctx.now())}] ${text}`;
			const person = await updateContact(ctx, personId, actor, (edit) => {
				edit.note = [edit.note, paragraph].filter(Boolean).join("\n\n");
			});
			ctx.events.publish({ type: "person", personId: person.id });
			return { id: person.id, appended: paragraph };
		},
	);

	for (const action of ["add", "remove"] as const) {
		tool(
			`${action}_tags`,
			"write",
			action === "add"
				? "Add tags to contacts by name and category, creating missing tags."
				: "Remove tags by name and category from the specified contacts only.",
			z.strictObject({
				personIds: z.array(id).min(1).max(MAX_LIMIT),
				tags: z.array(tagSaveSchema).min(1).max(MAX_LIMIT),
			}),
			async ({ personIds, tags }, signal) => {
				// Commit the whole batch before notifying anyone about a changed person.
				const at = ctx.now().toISOString();
				const change = { actor, groupId: newId() };
				const results = await ctx.db.transaction().execute(async (tx) => {
					const batch = [];
					for (const tag of tags) {
						signal.throwIfAborted();
						const { changed } = await tagPeople(tx, at, personIds, tag, action, change);
						batch.push({ tag, changed });
					}
					return batch;
				});
				for (const personId of new Set(results.flatMap(({ changed }) => changed))) {
					ctx.events.publish({ type: "person", personId });
				}
				return { results };
			},
		);
	}

	tool(
		"create_contact",
		"write",
		"Create a separate contact with name.local or name.latin. Other inputs are optional. Each of familyName and givenName accepts local and latin (up to 500 characters each). Exports use the parts for a single script only when both are present and match the full name. Supply up to 50 current roles, 50 titles per role, 50 personal contacts, 50 tags and a note. No role contacts or extension field. Tell the owner about possible duplicates for review in the app. This never merges people.",
		newContactSchema,
		async (input) => {
			const person = await createContact(ctx, input, actor);
			ctx.events.publish({ type: "person", personId: person.id });
			return person;
		},
	);

	return server;
}

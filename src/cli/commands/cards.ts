import type { Command } from "commander";
import { cardLookupSchema, lookupCards } from "../../server/domain/card-lookup.ts";
import { CARD_FILTERS } from "../../shared/api.ts";
import { type Bilingual, joinBilingual } from "../../shared/bilingual.ts";
import { dataOption, type Installation, out, withRuntime } from "../common.ts";

function caption(value: Bilingual) {
	return joinBilingual(value).replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ") || "—";
}

export function cardsCommand(program: Command) {
	program
		.command("cards")
		.description("list cards, including drafts without a contact")
		.addOption(dataOption())
		.option(
			"--query <text>",
			"require every space-separated word on the same card (up to 200 characters after trimming)",
		)
		.option("--status <status>", `filter by ${CARD_FILTERS.join(", ")} (default active)`)
		.option("--contact <id>", "only cards linked to this contact ID")
		.option("--limit <n>", "page size (1–200, default 50)")
		.option("--cursor <cursor>", "next cursor from the previous page")
		.option("--json", "print the card page as JSON")
		.action(async (options: Installation & { json?: boolean }) => {
			const filters = cardLookupSchema.parse(options);
			await withRuntime(options, async (ctx) => {
				const page = await lookupCards(ctx.db, filters);
				if (options.json) return out(JSON.stringify(page));
				for (const card of page.items) {
					const date = card.receivedDate ?? card.createdAt.slice(0, 10);
					out(
						[card.id, card.status, caption(card.name), caption(card.organization), date].join("\t"),
					);
				}
				if (page.nextCursor) out(`Next cursor: ${page.nextCursor}`);
			});
		});
}

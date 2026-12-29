import { badRequest } from "../../../shared/errors.ts";

export const WALLET = {
	upload: 700 * 1024 ** 2,
	entries: 20_010,
	json: 64 * 1024 ** 2,
	expanded: 1024 ** 3,
	cards: 5000,
	ignored: 100,
	page: 100,
	lifetime: 60 * 60 * 1000,
	// Bound retained names and JSON object overhead independently of compressed size.
	nameBytes: 8 * 1024 ** 2,
	items: 1_000_000,
	readers: 4,
} as const;

const limits = {
	"ZIP names": "wallet_zip_names",
	"data.json": "wallet_json_size",
	"JSON structure": "wallet_structure",
	"expanded bytes": "wallet_expanded",
	picture: "wallet_picture_size",
	cards: "wallet_cards",
	categories: "wallet_categories",
} as const;

export function checkSize(size: number, limit: number, field: keyof typeof limits) {
	if (size > limit)
		throw badRequest(`${field} exceeds the limit of ${limit}`, {
			reason: limits[field],
			field,
			size,
			limit,
		});
}

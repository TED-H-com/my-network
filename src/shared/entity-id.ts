import { z } from "zod";
import { isId } from "./ids.ts";

/** For request fields that can name new rows or need no existing row. */
export const entityId = z.string().refine(isId, "Expected a UUIDv7 id");

// Preserve the non-blank shape check, but never trim an ID into a different, valid key.
// Lookups apply isId after parsing so they can give their own missing-record response.
export const lookupId = z
	.string()
	.refine((value) => value.trim() !== "", "Expected a non-empty id");

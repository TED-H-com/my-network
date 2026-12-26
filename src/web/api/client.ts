import type { z } from "zod";
import {
	type CardList,
	type CardSummary,
	cardListSchema,
	cardSummarySchema,
} from "../../shared/api.ts";
import { ERROR_CODES, type ErrorCode } from "../../shared/errors.ts";

/** A failed API call, carrying the server's error code so screens can react to the cause. */
export class ApiError extends Error {
	readonly code: ErrorCode | "network";
	readonly status: number;

	constructor(code: ErrorCode | "network", message: string, status: number) {
		super(message);
		this.name = "ApiError";
		this.code = code;
		this.status = status;
	}
}

function isErrorCode(value: unknown): value is ErrorCode {
	return typeof value === "string" && (ERROR_CODES as readonly string[]).includes(value);
}

async function request<T>(path: string, schema: z.ZodType<T>, init?: RequestInit): Promise<T> {
	let response: Response;
	try {
		response = await fetch(path, { credentials: "same-origin", ...init });
	} catch (error) {
		throw new ApiError("network", error instanceof Error ? error.message : "Network error", 0);
	}
	const text = await response.text();
	let body: unknown;
	try {
		body = text === "" ? null : JSON.parse(text);
	} catch {
		body = null;
	}
	if (!response.ok) {
		const error =
			typeof body === "object" && body !== null && "error" in body
				? (body.error as { code?: unknown; message?: unknown })
				: undefined;
		throw new ApiError(
			isErrorCode(error?.code) ? error.code : "internal",
			typeof error?.message === "string" ? error.message : `HTTP ${response.status}`,
			response.status,
		);
	}
	return schema.parse(body);
}

export const api = {
	listCards(cursor?: string): Promise<CardList> {
		const query = cursor === undefined ? "" : `?cursor=${encodeURIComponent(cursor)}`;
		return request(`/api/cards${query}`, cardListSchema);
	},
	createCard(front: Blob, back?: Blob): Promise<CardSummary> {
		const form = new FormData();
		form.append("front", front, "front.jpg");
		if (back !== undefined) form.append("back", back, "back.jpg");
		return request("/api/cards", cardSummarySchema, { method: "POST", body: form });
	},
};

import { AppError } from "../../shared/errors.ts";
import { asArray, asRecord, asString } from "../ai/shape.ts";
import type { AppContext } from "../context.ts";
import { type Fields, mask } from "./fields.ts";
import { googleLabels } from "./labels.ts";
import { refreshGoogle } from "./oauth.ts";
import { endpoints, googleRequest, malformed } from "./transport.ts";

const readMask = `${mask},metadata`;
const sources = ["READ_SOURCE_TYPE_CONTACT"] as const;
export const batchSize = 200;
export interface Remote {
	resourceName: string;
	etag: string;
	source: Fields;
	updateTime: string | null;
	fields: Fields;
}
function readPerson(response: unknown): Remote | null {
	const fields = asRecord(asRecord(response)?.person);
	const resourceName = asString(fields?.resourceName);
	const source = asArray(asRecord(fields?.metadata)?.sources)
		.map(asRecord)
		.find((s) => s?.type === "CONTACT");
	const etag = asString(source?.etag) ?? asString(fields?.etag);
	if (!fields || !resourceName || !etag) return null;
	return {
		resourceName,
		etag,
		updateTime: asString(source?.updateTime),
		source: { type: "CONTACT", id: source?.id, etag },
		fields,
	};
}
function checkSize(items: unknown[]) {
	if (!items.length || items.length > batchSize)
		throw new AppError("bad_request", "Google batches require 1–200 people.");
}

// One access token per run. Only the encrypted refresh token survives the run.
export function peopleApi(ctx: AppContext, signal?: AbortSignal) {
	let access: string | undefined;
	async function authenticate() {
		access ??= await refreshGoogle(ctx, signal);
		return access;
	}
	async function request(path: string, body?: Fields, method = "POST") {
		const bearer = await authenticate();
		const create = path === "people:batchCreateContacts";
		signal?.throwIfAborted();
		const send = (token: string) =>
			googleRequest(
				endpoints(ctx).people + path,
				{
					headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
					...(body ? { method, body: JSON.stringify(body) } : {}),
				},
				[token],
				// Finish a mutation before releasing the worker lease. Reads can stop immediately.
				body ? undefined : signal,
				create,
			);
		try {
			return await send(bearer);
		} catch (error) {
			if (create || !(error instanceof AppError) || error.details?.status !== 401) throw error;
			access = await refreshGoogle(ctx, signal);
			return send(access);
		}
	}
	/** One entry per response: the contact, or null where Google answered NOT_FOUND. */
	async function batchGet(names: string[]) {
		checkSize(names);
		const params = new URLSearchParams({ personFields: readMask, sources: sources[0] });
		for (const name of names) params.append("resourceNames", name);
		const result = await request(`people:batchGet?${params}`);
		if (!Array.isArray(result.responses)) malformed();
		return asArray(result.responses).map((response) => {
			const person = readPerson(response);
			if (!person && asRecord(asRecord(response)?.status)?.code !== 5) malformed();
			return person;
		});
	}
	return {
		labels: googleLabels(ctx, request),
		authenticate,
		async get(names: string[]) {
			const people = new Map<string, Remote>();
			for (const person of await batchGet(names))
				if (person) people.set(person.resourceName, person);
			return people;
		},
		/**
		 * Whether Google still has one contact. Only Google's explicit NOT_FOUND counts as gone: a
		 * contact can come back under another resource name (`requestedResourceName` in the reference).
		 */
		async exists(name: string) {
			const [person, ...rest] = await batchGet([name]);
			if (person === undefined || rest.length) malformed();
			return person !== null;
		},
		async create(people: Fields[]) {
			checkSize(people);
			const result = await request("people:batchCreateContacts", {
				contacts: people.map((contactPerson) => ({ contactPerson })),
				readMask,
				sources,
			});
			const created = asArray(result.createdPeople);
			if (created.length !== people.length) malformed();
			return created.map(readPerson);
		},
		async update(items: { remote: Remote; fields: Fields }[]) {
			checkSize(items);
			const contacts = Object.fromEntries(
				items.map(({ remote, fields }) => [
					remote.resourceName,
					{
						...fields,
						resourceName: remote.resourceName,
						etag: remote.fields.etag,
						metadata: { sources: [remote.source] },
					},
				]),
			);
			const result = await request("people:batchUpdateContacts", {
				contacts,
				updateMask: mask,
				readMask,
				sources,
			});
			const updated = asRecord(result.updateResult) ?? malformed();
			return items.map(({ remote }) => readPerson(updated[remote.resourceName]));
		},
	};
}

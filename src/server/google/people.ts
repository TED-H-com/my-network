import { AppError } from "../../shared/errors.ts";
import { asArray, asRecord, asString } from "../ai/shape.ts";
import type { AppContext } from "../context.ts";
import { type Fields, fieldNames, mask } from "./fields.ts";
import { googleLabels } from "./labels.ts";
import { refreshGoogle } from "./oauth.ts";
import { type CreateDispatch, endpoints, googleRequest, malformed } from "./transport.ts";

const readMask = `${mask},metadata`;
const sources = ["READ_SOURCE_TYPE_CONTACT"] as const;
export const connectionParams = new URLSearchParams({
	personFields: readMask,
	sources: sources[0],
	requestSyncToken: "true",
	pageSize: "1000",
}).toString();
export const batchSize = 200;
export interface Remote {
	resourceName: string;
	etag: string;
	source: Fields;
	updateTime: string | null;
	fields: Fields;
}
export type Connection = { names: string[]; remote: Remote | null };

function connection(value: unknown): Connection {
	const row = asRecord(value);
	const name = asString(row?.resourceName);
	const meta = asRecord(row?.metadata);
	if (
		!name ||
		!meta ||
		(meta.previousResourceNames !== undefined && !Array.isArray(meta.previousResourceNames))
	)
		malformed();
	const names = [
		name,
		...asArray(meta.previousResourceNames).map((n) => asString(n) || malformed()),
	];
	if (meta.deleted === true) return { names, remote: null };
	const remote = readPerson({ person: row }) ?? malformed();
	if (!remote.updateTime || !Number.isFinite(Date.parse(remote.updateTime))) malformed();
	// An invalid list of values is not a deletion. Do not checkpoint such a page.
	for (const key of fieldNames) {
		const values = remote.fields[key];
		if (
			values !== undefined &&
			(!Array.isArray(values) || values.some((value) => !asRecord(value)))
		)
			malformed();
	}
	return { names, remote };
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
function peopleRequests(ctx: AppContext, signal?: AbortSignal) {
	let access: string | undefined;
	async function authenticate() {
		access ??= await refreshGoogle(ctx, signal);
		return access;
	}
	async function request(
		path: string,
		body?: Fields,
		method = body ? "POST" : "GET",
		create?: CreateDispatch,
		beforeDelete?: () => Promise<void>,
	) {
		const bearer = await authenticate();
		signal?.throwIfAborted();
		const send = async (token: string) => {
			// A 401 refresh starts a new transport timeout. Revalidate and renew first.
			if (beforeDelete) await beforeDelete();
			return googleRequest(
				endpoints(ctx).people + path,
				{
					headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
					method,
					...(body ? { body: JSON.stringify(body) } : {}),
				},
				[token],
				// Finish a mutation before releasing the worker lease. Reads can stop immediately.
				method === "GET" || create ? signal : undefined,
				create,
			);
		};
		try {
			return await send(bearer);
		} catch (error) {
			if (create || !(error instanceof AppError) || error.details?.status !== 401) throw error;
			access = await refreshGoogle(ctx, signal);
			return send(access);
		}
	}
	return { authenticate, request };
}

type PeopleRequest = ReturnType<typeof peopleRequests>["request"];

// Match by requested name even when Google returns a new resource name. Missing
// or duplicate responses must never be mistaken for a deleted contact.
async function getPeople(request: PeopleRequest, personFields: string, names: string[]) {
	checkSize(names);
	const params = new URLSearchParams({ personFields, sources: sources[0] });
	for (const name of names) params.append("resourceNames", name);
	const result = await request(`people:batchGet?${params}`);
	const responses = asArray(result.responses);
	if (responses.length !== names.length) malformed();
	const remaining = new Set(names);
	const people = new Map<string, Remote>();
	for (const response of responses) {
		const person = readPerson(response);
		const row = asRecord(response) ?? malformed();
		const name =
			"requestedResourceName" in row ? asString(row.requestedResourceName) : person?.resourceName;
		if (!name || !remaining.delete(name)) malformed();
		const status = row.status === undefined ? {} : (asRecord(row.status) ?? malformed());
		if (person) {
			if (status.code !== undefined && status.code !== 0) malformed();
			people.set(name, person);
		} else if (row.person != null || status.code !== 5) malformed();
	}
	return people;
}

async function listConnections(
	request: PeopleRequest,
	personFields: string,
	syncToken?: string,
	pageToken?: string,
) {
	const params = new URLSearchParams(connectionParams);
	params.set("personFields", personFields);
	if (syncToken) params.set("syncToken", syncToken);
	if (pageToken) params.set("pageToken", pageToken);
	const page = await request(`people/me/connections?${params}`);
	const next = asString(page.nextPageToken);
	const token = asString(page.nextSyncToken);
	if (!!next === !!token || (page.connections !== undefined && !Array.isArray(page.connections)))
		malformed();
	return { connections: asArray(page.connections).map(connection), next, token };
}

async function createContacts(request: PeopleRequest, people: Fields[], dispatch: CreateDispatch) {
	checkSize(people);
	const result = await request(
		"people:batchCreateContacts",
		{
			contacts: people.map((contactPerson) => ({ contactPerson })),
			readMask,
			sources,
		},
		"POST",
		dispatch,
	);
	const created = asArray(result.createdPeople);
	if (created.length !== people.length) malformed();
	return created.map((entry) => {
		const row = asRecord(entry);
		const code = asRecord(row?.status)?.code;
		// An unreadable person could still have been created. Only a definite
		// error in place of a person makes it safe to send this entry again.
		if (row?.person == null && typeof code === "number" && Number.isInteger(code) && code > 0)
			return "refused" as const;
		return readPerson(entry);
	});
}

async function updateContacts(request: PeopleRequest, items: { remote: Remote; fields: Fields }[]) {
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
}

export function peopleApi(ctx: AppContext, signal?: AbortSignal, includeBirthdays = false) {
	const personFields = includeBirthdays ? `${readMask},birthdays` : readMask;
	const { authenticate, request } = peopleRequests(ctx, signal);
	const get = (names: string[]) => getPeople(request, personFields, names);
	return {
		labels: googleLabels(ctx, request),
		authenticate,
		get,
		connections(syncToken?: string, pageToken?: string) {
			return listConnections(request, personFields, syncToken, pageToken);
		},
		async lookup(name: string): Promise<Remote | null> {
			return (await get([name])).get(name) ?? null;
		},
		async deleteContact(name: string, reserve?: () => Promise<void>) {
			if (!/^people\/[^/?#]+$/.test(name)) malformed();
			await request(`${name}:deleteContact`, undefined, "DELETE", undefined, reserve);
		},
		create(people: Fields[], dispatch: CreateDispatch = { dispatched: false }) {
			return createContacts(request, people, dispatch);
		},
		update(items: { remote: Remote; fields: Fields }[]) {
			return updateContacts(request, items);
		},
	};
}

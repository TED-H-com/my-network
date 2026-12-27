import { createHash, randomUUID } from "node:crypto";
import { AppError } from "../../src/shared/errors.ts";
import type { MockReply } from "./dialects.ts";
import type { MockStep } from "./steps.ts";
import { asArray, asRecord } from "./values.ts";

type Fields = Record<string, unknown>;
type Group = {
	resourceName: string;
	etag: string;
	name: string;
	groupType: "USER_CONTACT_GROUP" | "SYSTEM_CONTACT_GROUP";
	clientData: unknown[];
};
type Grant = {
	client: string;
	challenge: string;
	redirect: string;
	scopes: string[];
	email?: string;
	verified: boolean;
};
const account = "me@example.com";
const scopes = ["openid", "email", "https://www.googleapis.com/auth/contacts"];

function idToken(grant: Grant) {
	if (!grant.scopes.includes("openid") || !grant.scopes.includes("email")) return undefined;
	const encode = (data: Fields) => Buffer.from(JSON.stringify(data)).toString("base64url");
	return `${encode({ alg: "none", typ: "JWT" })}.${encode({ email: grant.email, email_verified: grant.verified })}.`;
}

export class GoogleMock {
	email = account;
	emailVerified = true;
	loseNextUpdate: "500" | "drop" | null = null;
	private lastWrite = 0;
	private readonly aliases = new Map<string, string>();
	readonly contacts = new Map<string, Fields>();
	readonly groups = new Map<string, Group>();
	readonly revoked: string[] = [];
	readonly codes = new Map<string, Grant>();
	readonly refresh = new Map<string, string>();
	readonly access = new Map<string, string>();
	constructor() {
		this.reset();
	}
	addGroup(name: string, clientData: unknown[] = []) {
		const resourceName = `contactGroups/${randomUUID()}`;
		const group: Group = {
			resourceName,
			etag: randomUUID(),
			name,
			groupType: "USER_CONTACT_GROUP",
			clientData,
		};
		this.groups.set(resourceName, group);
		return group;
	}
	reset() {
		this.email = account;
		this.emailVerified = true;
		this.loseNextUpdate = null;
		this.contacts.clear();
		this.aliases.clear();
		this.groups.clear();
		for (const name of ["myContacts", "starred"]) {
			const resourceName = `contactGroups/${name}`;
			this.groups.set(resourceName, {
				resourceName,
				etag: randomUUID(),
				name,
				groupType: "SYSTEM_CONTACT_GROUP",
				clientData: [],
			});
		}
		this.revoked.length = 0;
		this.codes.clear();
		this.refresh.clear();
		this.access.clear();
	}
	deleteContact(resourceName: string) {
		return this.contacts.delete(resourceName);
	}
	rename(from: string, to = `people/c${randomUUID()}`) {
		const person = this.contacts.get(from);
		if (!person || this.contacts.has(to))
			throw new AppError("bad_request", "Invalid contact rename");
		this.aliases.delete(to);
		this.contacts.set(to, { ...person, resourceName: to });
		this.fold(from, to);
		return to;
	}
	fold(from: string, into: string) {
		if (from === into || !this.contacts.has(into) || !this.contacts.delete(from))
			throw new AppError("bad_request", "Invalid contact fold");
		for (const [alias, target] of this.aliases) {
			if (target === from) this.aliases.set(alias, into);
		}
		this.aliases.set(from, into);
	}
	edit(resourceName: string, patch: Fields) {
		this.aliases.delete(resourceName);
		const etag = randomUUID();
		this.lastWrite = Math.max(Date.now(), this.lastWrite + 1);
		const updateTime = new Date(this.lastWrite).toISOString();
		const value = {
			...this.contacts.get(resourceName),
			...patch,
			resourceName,
			etag,
			metadata: { sources: [{ type: "CONTACT", id: resourceName.slice(7), etag, updateTime }] },
		};
		this.contacts.set(resourceName, value);
		return { person: value };
	}
	respond(
		url: URL,
		method: string,
		bearer: string | undefined,
		raw: string,
		step: MockStep,
	): MockReply & { drop?: boolean } {
		const headers: Record<string, string> = {};
		const reply = (body: unknown, status = 200) => ({ body, status, headers });
		const path = url.pathname;
		const query = url.searchParams;
		const form = new URLSearchParams(raw);
		const invalid = () => reply({ error: "invalid_grant" }, 400);
		if (step.retryAfterSeconds !== undefined)
			headers["retry-after"] = String(step.retryAfterSeconds);
		if (step.status && step.status >= 400) {
			if (path === "/token" && step.status === 400) return invalid();
			return reply(step.value ?? { error: { code: step.status } }, step.status);
		}
		if (step.body === "malformed") return reply(null);
		if (path === "/o/oauth2/v2/auth" && method === "GET") {
			const requested = query.get("scope")?.split(" ") ?? [];
			const client = query.get("client_id"),
				challenge = query.get("code_challenge"),
				redirect = query.get("redirect_uri");
			if (
				!client ||
				!redirect ||
				!challenge ||
				query.get("code_challenge_method") !== "S256" ||
				query.get("response_type") !== "code" ||
				requested.length !== scopes.length ||
				!scopes.every((scope) => requested.includes(scope))
			)
				return invalid();
			const callback = new URL(redirect);
			if (!["localhost", "127.0.0.1"].includes(callback.hostname)) return invalid();
			const code = randomUUID();
			this.codes.set(code, {
				client,
				challenge,
				redirect,
				scopes: requested,
				email: this.email,
				verified: this.emailVerified,
			});
			callback.searchParams.set("code", code);
			callback.searchParams.set("state", query.get("state") ?? "");
			headers.location = callback.href;
			return reply({}, 302);
		}
		if (path === "/token" && method === "POST") {
			const client = form.get("client_id");
			if (!client || !form.get("client_secret")) return invalid();
			const access_token = randomUUID();
			if (form.get("grant_type") === "authorization_code") {
				const code = form.get("code") ?? "";
				const grant = this.codes.get(code);
				this.codes.delete(code);
				if (
					!grant ||
					grant.client !== client ||
					grant.redirect !== form.get("redirect_uri") ||
					grant.challenge !==
						createHash("sha256")
							.update(form.get("code_verifier") ?? "")
							.digest("base64url")
				)
					return invalid();
				const refresh_token = randomUUID();
				this.refresh.set(refresh_token, client);
				this.access.set(access_token, refresh_token);
				return reply({ access_token, refresh_token, expires_in: 3600, id_token: idToken(grant) });
			}
			const refresh = form.get("refresh_token") ?? "";
			if (form.get("grant_type") !== "refresh_token" || this.refresh.get(refresh) !== client)
				return invalid();
			this.access.set(access_token, refresh);
			return reply({ access_token, expires_in: 3600 });
		}
		if (path === "/revoke" && method === "POST") {
			const refresh = form.get("token") ?? "";
			if (!this.refresh.delete(refresh)) return invalid();
			this.revoked.push(refresh);
			return reply({});
		}
		const token = this.access.get(bearer?.replace(/^Bearer /, "") ?? "");
		if (!token || !this.refresh.has(token)) return reply({ error: "unauthorized" }, 401);
		const bad = () => reply({ error: { code: 400, status: "INVALID_ARGUMENT" } }, 400);
		let body: Fields = {};
		if (raw)
			try {
				body = asRecord(JSON.parse(raw)) ?? {};
			} catch {
				return bad();
			}
		if (path === "/v1/contactGroups" || path.startsWith("/v1/contactGroups/")) {
			const groups = [...this.groups.values()];
			const duplicate = () => reply({ error: { code: 409, status: "ALREADY_EXISTS" } }, 409);
			if (method === "GET" && path === "/v1/contactGroups") {
				const fields = (query.get("groupFields") || "name,groupType,metadata,memberCount").split(
					",",
				);
				return reply({
					contactGroups: groups.map((group) => {
						const row: Fields = { resourceName: group.resourceName, etag: group.etag };
						for (const key of fields) {
							if (key === "name" || key === "groupType" || key === "clientData")
								row[key] = group[key];
							if (key === "metadata") row.metadata = { deleted: false };
							if (key === "memberCount")
								row.memberCount = [...this.contacts.values()].filter((person) =>
									asArray(person.memberships).some(
										(m) =>
											asRecord(asRecord(m)?.contactGroupMembership)?.contactGroupResourceName ===
											group.resourceName,
									),
								).length;
						}
						return row;
					}),
				});
			}
			const input = asRecord(body.contactGroup);
			if (!input) return bad();
			const { name, clientData } = input;
			if (method === "POST" && path === "/v1/contactGroups") {
				if (typeof name !== "string" || !name) return bad();
				if (groups.some((g) => g.name === name)) return duplicate();
				return reply(this.addGroup(name, asArray(clientData)));
			}
			if (method !== "PUT") return bad();
			const group = this.groups.get(path.slice(4));
			if (!group) return reply({}, 404);
			if (input.resourceName !== group.resourceName) return bad();
			// Strictest reading of an unspecified rule: an update names the version it read.
			if (input.etag !== group.etag)
				return reply({ error: { code: 400, status: "FAILED_PRECONDITION" } }, 400);
			const fields = String(body.updateGroupFields || "name").split(",");
			if (fields.some((key) => key !== "name" && key !== "clientData")) return bad();
			if (fields.includes("name")) {
				if (group.groupType === "SYSTEM_CONTACT_GROUP" || typeof name !== "string" || !name)
					return bad();
				if (groups.some((g) => g !== group && g.name === name)) return duplicate();
				group.name = name;
			}
			if (fields.includes("clientData")) group.clientData = asArray(clientData);
			group.etag = randomUUID();
			return reply(group);
		}
		if (method === "DELETE" && path.endsWith(":deleteContact")) {
			if (raw) return bad();
			return this.deleteContact(path.slice(4, -":deleteContact".length))
				? reply(undefined)
				: reply({ error: { code: 404, status: "NOT_FOUND" } }, 404);
		}
		if (path === "/v1/people:batchGet" && method === "GET") {
			const names = query.getAll("resourceNames");
			if (!query.get("personFields") || !names.length || names.length > 200) return bad();
			if (step.value !== undefined) return reply(step.value);
			return reply({
				responses: names.map((requestedResourceName) => {
					const person = this.contacts.get(
						this.aliases.get(requestedResourceName) ?? requestedResourceName,
					);
					return person
						? { requestedResourceName, person }
						: { requestedResourceName, status: { code: 5 } };
				}),
			});
		}
		if (method !== "POST" || !body.readMask) return bad();
		if (path === "/v1/people:batchCreateContacts") {
			const contacts = asArray(body.contacts).map((item) =>
				asRecord(asRecord(item)?.contactPerson),
			);
			if (!contacts.length || contacts.length > 200 || contacts.some((c) => !c)) return bad();
			return reply({
				createdPeople: contacts.map((fields) => this.edit(`people/c${randomUUID()}`, fields ?? {})),
			});
		}
		if (path === "/v1/people:batchUpdateContacts") {
			const entries = Object.entries(asRecord(body.contacts) ?? {});
			if (!entries.length || entries.length > 200 || !body.updateMask) return bad();
			if (entries.some(([name]) => this.aliases.has(name)))
				return reply({ error: { code: 404, status: "NOT_FOUND" } }, 404);
			const mask = String(body.updateMask).split(",");
			const updateResult: Fields = {};
			for (const [name, value] of entries) {
				const fields = asRecord(value);
				const contact = this.contacts.get(name);
				const source = asArray(asRecord(fields?.metadata)?.sources)
					.map(asRecord)
					.find((s) => s?.type === "CONTACT");
				updateResult[name] = !contact
					? { status: { code: 5 } }
					: !fields || (source?.etag ?? fields.etag) !== contact.etag
						? { status: { code: 9, message: "failedPrecondition" } }
						: this.edit(name, Object.fromEntries(mask.map((key) => [key, fields[key] ?? []])));
			}
			const lost = this.loseNextUpdate;
			this.loseNextUpdate = null;
			if (lost === "drop") return { ...reply(null), drop: true };
			if (lost === "500") return reply({ error: { code: 500 } }, 500);
			return reply({ updateResult });
		}
		return reply({}, 404);
	}
}

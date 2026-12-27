import { AppError } from "../../shared/errors.ts";
import type { Tag } from "../../shared/model.ts";
import { asArray, asRecord, asString } from "../ai/shape.ts";
import type { AppContext } from "../context.ts";
import { groupBy } from "../db/util.ts";
import type { Fields } from "./fields.ts";
import { malformed } from "./transport.ts";

const marker = "myNetworkTag";
const groupFields = "name,groupType,clientData";
type Request = (path: string, body?: Fields, method?: "PUT") => Promise<Fields>;
type Label = { name: string; ids: string[] };
type Group = Label & { resourceName: string };
type ListedGroup = Group & { etag: string; clientData: readonly unknown[] };

export class ManagedGroups {
	readonly names = new Map<string, string>();
	readonly byTag = new Map<string, string>();
	// Includes deleted and retired tags. Their memberships still belong to us.
	readonly byResource = new Map<string, string>();
	readonly tags: Tag[];
	constructor(groups: Iterable<Group>, tags: Tag[] = []) {
		this.tags = tags;
		for (const group of groups) this.add(group);
	}
	add({ name, resourceName, ids }: Group) {
		this.names.set(resourceName, name);
		if (ids.length) this.byResource.set(resourceName, name);
		for (const id of ids) this.byTag.set(id, resourceName);
	}
	resources(ids: string[]) {
		return [...new Set(ids.map((id) => this.byTag.get(id) ?? malformed()))].sort();
	}
}

async function listGroups(request: Request) {
	const groups = new Map<string, ListedGroup>();
	let pageToken = "";
	do {
		const params = new URLSearchParams({ pageSize: "1000", groupFields });
		if (pageToken) params.set("pageToken", pageToken);
		const result = await request(`contactGroups?${params}`);
		for (const group of asArray(result.contactGroups).map(asRecord)) {
			if (group?.groupType !== "USER_CONTACT_GROUP") continue;
			const { name, resourceName } = group;
			if (
				typeof name !== "string" ||
				typeof resourceName !== "string" ||
				!/^contactGroups\/[^/?#]+$/.test(resourceName)
			)
				malformed();
			const clientData = asArray(group.clientData);
			const ids = clientData
				.map(asRecord)
				.flatMap((entry) => (entry?.key === marker ? [asString(entry.value) ?? ""] : []));
			const etag = asString(group.etag) ?? "";
			groups.set(name, { name, resourceName, etag, clientData, ids });
		}
		pageToken = asString(result.nextPageToken) ?? "";
	} while (pageToken);
	return groups;
}

const markers = (ids: string[]) => ids.map((value) => ({ key: marker, value }));

async function update(request: Request, group: ListedGroup, fields: Fields) {
	// Send the listed etag, as for contacts: Google's reference neither requires nor forbids it.
	const etag = group.etag ? { etag: group.etag } : {};
	const result = await request(
		group.resourceName,
		{
			contactGroup: { resourceName: group.resourceName, ...etag, ...fields },
			updateGroupFields: Object.keys(fields).join(","),
			readGroupFields: groupFields,
		},
		"PUT",
	);
	// A rename followed by a new marker writes the same group twice in one send.
	group.etag = asString(result.etag) ?? group.etag;
}

async function mark(request: Request, group: ListedGroup, ids: string[]) {
	if (group.ids.length === ids.length && ids.every((id) => group.ids.includes(id))) return;
	const clientData = [
		...group.clientData.filter((entry) => asRecord(entry)?.key !== marker),
		...markers(ids),
	];
	await update(request, group, { clientData });
	group.ids = ids;
}

// Reconcile identities before matching by name. Otherwise a rename can adopt the target
// prematurely or give the old group to a new tag that reused its name.
async function reconcile(tags: Tag[], request: Request, groups: Map<string, ListedGroup>) {
	const names = new Map(tags.map((t) => [t.id, t.name]));
	const retired: ListedGroup[] = [];
	for (const group of [...groups.values()]) {
		const targets = group.ids.flatMap((id) => names.get(id) ?? []);
		const name = targets[0];
		if (!name || targets.includes(group.name)) continue;
		try {
			await update(request, group, { name });
			groups.delete(group.name);
			group.name = name;
			groups.set(name, group);
		} catch (error) {
			if (!(error instanceof AppError) || error.details?.status !== 409) throw error;
			if (!groups.has(name)) {
				// The owner may have created the target after the list request.
				const target = (await listGroups(request)).get(name);
				if (!target) throw error;
				groups.set(name, target);
			}
			retired.push(group);
		}
	}
	// Google requires unique names. Equal names in different categories share a label.
	const missing = new Map<string, Label>();
	const tagsByName = groupBy(tags, (tag) => tag.name);
	for (const [name, matching] of tagsByName) {
		const ids = matching.map((tag) => tag.id);
		const group = groups.get(name);
		if (group) await mark(request, group, ids);
		else for (const id of ids) missing.set(id, { name, ids });
	}
	// Adopt first so an interrupted rename can be completed on the next run.
	for (const group of retired) {
		if (!tagsByName.has(group.name)) await mark(request, group, ["retired"]);
	}
	return missing;
}

// A fresh directory for each send or Review answer, shared across all batches.
export function googleLabels(ctx: AppContext, request: Request) {
	let tags: Tag[] | undefined;
	let listed: Map<string, ListedGroup> | undefined;
	let missing: Map<string, Label> | undefined;
	let managed: ManagedGroups | undefined;
	return async function labels(tagIds?: string[]) {
		listed ??= await listGroups(request);
		tags ??= await ctx.db
			.selectFrom("tag")
			.select(["id", "name", "category"])
			.orderBy("id")
			.execute();
		// Review reads the current memberships without changing the owner's groups.
		if (!tagIds) return managed ?? new ManagedGroups(listed.values(), tags);
		missing ??= await reconcile(tags, request, listed);
		managed ??= new ManagedGroups(listed.values(), tags);
		// Only create groups needed by contacts selected for this batch.
		for (const id of tagIds) {
			if (managed.byTag.has(id)) continue;
			const label = missing.get(id);
			if (!label) throw new AppError("conflict", "Tags changed during the Google send.");
			const result = await request("contactGroups", {
				contactGroup: { name: label.name, clientData: markers(label.ids) },
			});
			const resourceName = asString(result.resourceName) ?? malformed();
			managed.add({ ...label, resourceName });
		}
		return managed;
	};
}

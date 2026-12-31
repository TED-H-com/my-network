import {
	ColumnNode,
	type KyselyPlugin,
	OrderByItemNode,
	OrderByNode,
	type PluginTransformQueryArgs,
	type PluginTransformResultArgs,
	QueryNode,
	type QueryResult,
	RawNode,
	type RootOperationNode,
	SelectQueryNode,
	type SetOperationNode,
	sql,
	TableNode,
	type UnknownRow,
	UpdateQueryNode,
} from "kysely";

/**
 * Staging for tests about two things happening at once.
 *
 * Statements that race in production miss each other by a fraction of a millisecond in a test,
 * so a test that merely starts two calls together proves little. These plugins hold back the
 * answer to a chosen query, which puts a caller exactly between two of its statements. Nothing is
 * faked: every query runs on the real database, only later than it would have.
 */

/** A `select` that reads from the given table. */
export function readsTable(table: string): (node: RootOperationNode) => boolean {
	return (node) => {
		if (!SelectQueryNode.is(node)) return false;
		const from = node.from?.froms[0];
		return from !== undefined && TableNode.is(from) && from.table.identifier.name === table;
	};
}

/** Count returned rows without retaining them. A snapshot can share the same observer. */
export function measureReads(
	table: string,
	record: (size: number, first: UnknownRow | undefined) => void,
): KyselyPlugin {
	const matches = readsTable(table);
	const reads = new Set<string>();
	return {
		transformQuery({ node, queryId }) {
			if (matches(node)) reads.add(queryId.queryId);
			return node;
		},
		async transformResult({ queryId, result }) {
			if (reads.delete(queryId.queryId)) record(result.rows.length, result.rows[0]);
			return result;
		},
	};
}

/** An update that writes the given column, including when other columns change with it. */
export function writesColumn(table: string, name: string): (node: RootOperationNode) => boolean {
	return (node) =>
		UpdateQueryNode.is(node) &&
		node.table !== undefined &&
		TableNode.is(node.table) &&
		node.table.table.identifier.name === table &&
		node.updates?.some(({ column }) => ColumnNode.is(column) && column.column.name === name) ===
			true;
}

/**
 * Makes callers that would pass each other meet. The answer to every matching query is held until
 * as many are held as there are `parties`, and then all of them go on at the same moment, each
 * having read what the others read. A query nobody joins within `waitMs` goes on alone: that is
 * what it looks like when the database makes the others wait their turn.
 */
export class Rendezvous implements KyselyPlugin {
	readonly #match: (node: RootOperationNode) => boolean;
	readonly #parties: number;
	readonly #waitMs: number;
	readonly #chosen = new Set<string>();
	#held: (() => void)[] = [];

	constructor(match: (node: RootOperationNode) => boolean, parties = 2, waitMs = 150) {
		this.#match = match;
		this.#parties = parties;
		this.#waitMs = waitMs;
	}

	transformQuery(args: PluginTransformQueryArgs): RootOperationNode {
		if (this.#match(args.node)) this.#chosen.add(args.queryId.queryId);
		return args.node;
	}

	async transformResult(args: PluginTransformResultArgs): Promise<QueryResult<UnknownRow>> {
		if (this.#chosen.delete(args.queryId.queryId)) await this.#meet();
		return args.result;
	}

	#meet(): Promise<void> {
		return new Promise((resolve) => {
			const go = (): void => {
				clearTimeout(alone);
				resolve();
			};
			const alone = setTimeout(() => {
				this.#held = this.#held.filter((held) => held !== go);
				resolve();
			}, this.#waitMs);
			this.#held.push(go);
			if (this.#held.length < this.#parties) return;
			const together = this.#held;
			this.#held = [];
			for (const held of together) held();
		});
	}
}

/**
 * Stops one caller right after the first matching query: `reached` resolves when its answer has
 * arrived, and the caller goes on when the test calls `release`.
 */
export class Hold implements KyselyPlugin {
	readonly #match: (node: RootOperationNode) => boolean;
	/** Resolves when the caller has its answer and stands still. */
	readonly reached: Promise<void>;
	/** Lets the caller go on. */
	release: () => void = () => {};
	readonly #released: Promise<void>;
	#arrive: () => void = () => {};
	#chosen: string | null = null;
	#taken = false;

	constructor(match: (node: RootOperationNode) => boolean) {
		this.#match = match;
		this.reached = new Promise((resolve) => {
			this.#arrive = resolve;
		});
		this.#released = new Promise((resolve) => {
			this.release = resolve;
		});
	}

	transformQuery(args: PluginTransformQueryArgs): RootOperationNode {
		if (!this.#taken && this.#match(args.node)) {
			this.#taken = true;
			this.#chosen = args.queryId.queryId;
		}
		return args.node;
	}

	async transformResult(args: PluginTransformResultArgs): Promise<QueryResult<UnknownRow>> {
		if (args.queryId.queryId === this.#chosen) {
			this.#chosen = null;
			this.#arrive();
			await this.#released;
		}
		return args.result;
	}
}

/**
 * Has the database hand rows over in an order of its own choosing wherever a query leaves the
 * order open, and in another one every time. It always may: SQLite happens to read rows in the
 * order they were written and Postgres in the order they lie on disk, where a row that is changed
 * moves behind the others, and neither promises anything. What a query does ask for is kept;
 * `random()` only decides between rows the query says nothing about. Nothing is faked: it is the
 * real database that sorts.
 */
export class AnyOrder implements KyselyPlugin {
	transformQuery(args: PluginTransformQueryArgs): RootOperationNode {
		const node = args.node;
		if (!SelectQueryNode.is(node)) return node;
		// The rows of a union can only be sorted by what they select.
		const parts = node.setOperations;
		if (parts !== undefined && parts.length > 0)
			return { ...node, setOperations: parts.map(withoutAnyOrder) };
		// Neither can distinct rows.
		if (node.distinctOn !== undefined) return node;
		if (node.frontModifiers?.some((modifier) => modifier.modifier === "Distinct")) return node;
		return QueryNode.cloneWithOrderByItems(node, [anyRow]);
	}

	async transformResult(args: PluginTransformResultArgs): Promise<QueryResult<UnknownRow>> {
		return args.result;
	}
}

/** The order `AnyOrder` adds. */
const anyRow = OrderByItemNode.create(sql`random()`.toOperationNode());
// Other plugins copy the nodes they pass on, so the order is known by what it says.
const isAnyRow = ({ orderBy, direction }: OrderByItemNode) =>
	RawNode.is(orderBy) && orderBy.sqlFragments.join("") === "random()" && direction === undefined;

// A part of a union is built, and so given this order, before the union takes it in. SQLite and
// Postgres then refuse the order, because it would sort the whole union by something unselected.
function withoutAnyOrder(operation: SetOperationNode): SetOperationNode {
	const part = operation.expression;
	if (!SelectQueryNode.is(part) || !part.orderBy?.items.some(isAnyRow)) return operation;
	const { orderBy, ...rest } = part;
	const items = orderBy?.items.filter((item) => !isAnyRow(item)) ?? [];
	const expression: SelectQueryNode =
		items.length > 0 ? { ...rest, orderBy: OrderByNode.create(items) } : rest;
	return { ...operation, expression };
}

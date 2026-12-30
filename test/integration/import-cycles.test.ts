import { readdirSync } from "node:fs";
import { posix } from "node:path";
import { isImportDeclaration, isStringLiteral } from "typescript/ast";
import { API } from "typescript/sync";
import { expect, it } from "vitest";

type Graph = Map<string, string[]>;

function sourceImports(): Graph {
	const graph: Graph = new Map();
	for (const entry of readdirSync("src", { recursive: true, withFileTypes: true })) {
		if (!entry.isFile() || !/\.tsx?$/.test(entry.name) || /\.test\.tsx?$/.test(entry.name))
			continue;
		graph.set(posix.join(entry.parentPath.replaceAll("\\", "/"), entry.name), []);
	}

	using compiler = new API();
	for (const [file, imports] of graph) {
		using parsed = compiler.createSourceFileFromFile(file);
		for (const statement of parsed.sourceFile.statements) {
			// Include type-only, multiline and side-effect imports, as in the external scan.
			if (!isImportDeclaration(statement) || !isStringLiteral(statement.moduleSpecifier)) continue;
			const specifier = statement.moduleSpecifier.text;
			if (!specifier.startsWith(".")) continue;
			const target = posix.join(posix.dirname(file), specifier);
			if (graph.has(target)) imports.push(target);
		}
	}
	return graph;
}

// Kosaraju's algorithm: in reverse finishing order, each new walk along the reversed
// edges visits exactly one strongly connected component.
function cycles(graph: Graph) {
	const reversed: Graph = new Map();
	for (const file of graph.keys()) reversed.set(file, []);
	for (const [file, imports] of graph) {
		for (const target of imports) reversed.get(target)?.push(file);
	}
	const seen = new Set<string>();
	function visit(edges: Graph, file: string, finished: string[]) {
		if (seen.has(file)) return;
		seen.add(file);
		for (const target of edges.get(file) ?? []) visit(edges, target, finished);
		finished.push(file);
	}

	const order: string[] = [];
	for (const file of graph.keys()) visit(graph, file, order);
	seen.clear();
	const result: string[][] = [];
	for (const file of order.reverse()) {
		const component: string[] = [];
		visit(reversed, file, component);
		if (component.length > 1) result.push(component.sort());
	}
	return result;
}

it("has no new import cycles among non-test TypeScript sources under src", () => {
	// merge-values imports the Mapped type from mapping, which imports sentContributions
	// back. Remove this allowance when the pair is separated.
	const allowed = ["src/server/domain/merge-values.ts", "src/server/google/mapping.ts"];
	const found = cycles(sourceImports());
	expect(
		found,
		`Import cycles: ${JSON.stringify(found)}. Remove the allowance if the pair is gone.`,
	).toEqual([allowed]);
});

import { afterEach, beforeEach, expect, it } from "vitest";
import { person } from "../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { reviewSubject as key } from "../../shared/review.ts";
import type { AppContext } from "../context.ts";
import type { ReviewItemTable } from "../db/schema.ts";
import { deletePerson } from "./lifecycle.ts";
import { mergePeople, undoMergePeople } from "./merge.ts";
import { savePerson } from "./people.ts";
import { getReviewRow, openReviewItem } from "./review.ts";
import { answerReviewItem } from "./review-actions.ts";

const print = (text: string) => process.stdout.write(`${text}\n`);

const at = "2026-05-01T12:00:00.000Z";
let runtime: TestRuntime;
let ctx: AppContext;
beforeEach(async () => {
	runtime = await createTestRuntime({}, { now: () => new Date(at) });
	ctx = runtime.ctx;
});
afterEach(async () => {
	await runtime.dispose();
});

function rng(seed: number) {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

type Options = {
	people: number;
	questions: number;
	steps: number;
	answers: boolean;
	erase: boolean;
};

async function setup(seed: number, options: Options) {
	const random = rng(seed);
	const pick = <T>(list: T[]) => list[Math.floor(random() * list.length)] as T;
	const names = new Map<string, string>();
	const ids: string[] = [];
	for (let i = 0; i < options.people; i++) {
		const name = `P${i}`;
		const { id } = await savePerson(
			ctx,
			null,
			{ edit: person({ latin: `${name} s${seed}` }), baseUpdatedAt: null },
			"owner",
		);
		names.set(id, name);
		ids.push(id);
	}
	const named = (text: string) => {
		let result = text;
		for (const [id, name] of names) result = result.replaceAll(id, name);
		return result;
	};
	const log: string[] = [];
	const questions: { id: string; a: string; b: string; original: ReviewItemTable }[] = [];
	const answered = new Map<string, ReviewItemTable>();
	const subjects = new Set<string>();
	while (questions.length < options.questions) {
		const a = pick(ids);
		const b = pick(ids);
		if (a === b || subjects.has(key.duplicatePair(a, b))) continue;
		subjects.add(key.duplicatePair(a, b));
		const id = await openReviewItem(ctx.db, at, {
			kind: "duplicate_person",
			subjectKey: key.duplicatePair(a, b),
			personId: a,
			payload: { scope: "pair", personIds: [a, b], reasons: ["email"], faceSimilarity: null },
		});
		expect.assert(id);
		const original = await getReviewRow(ctx.db, id);
		questions.push({ id, a, b, original });
		log.push(`pair(${named(a)},${named(b)}) = Q${questions.length - 1}`);
	}
	const qname = (id: string) => `Q${questions.findIndex((q) => q.id === id)}`;
	const erased = new Set<string>();
	const people = async () =>
		new Map(
			(
				await ctx.db
					.selectFrom("person")
					.select(["id", "status", "merged_into"])
					.where("id", "in", ids)
					.execute()
			).map((row) => [row.id, row]),
		);
	const current = (all: Awaited<ReturnType<typeof people>>, id: string) => {
		let at = id;
		for (let i = 0; i < 50; i++) {
			const row = all.get(at);
			if (!row) return undefined;
			if (row.status !== "merged" || !row.merged_into) return at;
			at = row.merged_into;
		}
		return undefined;
	};
	const problems: string[] = [];
	const rows = async () =>
		new Map(
			(
				await ctx.db
					.selectFrom("review_item")
					.selectAll()
					.where(
						"id",
						"in",
						questions.map((q) => q.id),
					)
					.execute()
			).map((row) => [row.id, row]),
		);
	const undoable = (all: Awaited<ReturnType<typeof people>>) =>
		ids.filter((id) => {
			const row = all.get(id);
			return (
				row?.status === "merged" && row.merged_into && all.get(row.merged_into)?.status === "active"
			);
		});
	return {
		random,
		pick,
		names,
		named,
		ids,
		log,
		questions,
		answered,
		qname,
		erased,
		people,
		current,
		problems,
		rows,
		undoable,
	};
}

type World = Awaited<ReturnType<typeof setup>>;

async function check(world: World, stage: string) {
	const { named, questions, answered, qname, people, current, problems, rows } = world;
	if (!trace && noMid) return;
	const saved = await rows();
	if (trace) {
		const lines = [stage];
		for (const q of questions) {
			const row = saved.get(q.id);
			const subject = row?.subject_key.startsWith("replaced:")
				? `replaced:${qname(row.subject_key.slice(9))}`
				: row?.subject_key;
			lines.push(
				named(
					`  ${qname(q.id)} ${row?.status ?? "missing"} ${subject ?? ""} ${row?.payload_json ?? ""} ${row?.resolution_json ?? ""}`,
				),
			);
		}
		print(lines.join("\n"));
	}
	if (noMid) return;
	const all = await people();
	for (const q of questions) {
		const row = saved.get(q.id);
		if (answered.has(q.id) || row?.status !== "open") continue;
		const got = JSON.parse(row.payload_json).personIds as string[];
		const want = [current(all, q.a), current(all, q.b)];
		if (got.some((id) => all.get(id)?.status !== "active"))
			problems.push(
				named(`${stage}: open ${qname(q.id)} names an inactive or deleted person: ${got}`),
			);
		if (
			!want[0] ||
			!want[1] ||
			want[0] === want[1] ||
			want.join() !== got.join() ||
			row.subject_key !== key.duplicatePair(want[0], want[1]) ||
			row.person_id !== want[0]
		)
			problems.push(named(`${stage}: open ${qname(q.id)} on ${got}, persons now ${want}`));
	}
}

async function world(seed: number, options: Options) {
	const w = await setup(seed, options);
	const {
		random,
		pick,
		names,
		named,
		ids,
		log,
		questions,
		answered,
		qname,
		erased,
		people,
		problems,
		rows,
		undoable,
	} = w;
	for (let step = 0; step < options.steps; step++) {
		const all = await people();
		const top = ids.filter((id) => all.get(id)?.status === "active");
		const available = undoable(all);
		const choice = random();
		try {
			if (options.answers && choice < 0.15) {
				const saved = await rows();
				const open = questions.filter(
					(q) => !answered.has(q.id) && saved.get(q.id)?.status === "open",
				);
				if (!open.length) continue;
				const q = pick(open);
				await answerReviewItem(ctx, q.id, { action: "different" }, "owner");
				answered.set(q.id, await getReviewRow(ctx.db, q.id));
				log.push(`different(${qname(q.id)})`);
			} else if (options.erase && choice < 0.2) {
				if (top.length < 3) continue;
				const victim = pick(top);
				await deletePerson(ctx, victim, { deleteCards: true }, "owner");
				erased.add(victim);
				for (const [id, row] of all) {
					let at: string | null | undefined = id;
					while (at && at !== victim) at = all.get(at)?.merged_into;
					if (at === victim || row.id === victim) erased.add(id);
				}
				log.push(`delete(${named(victim)})`);
			} else if (choice < 0.6 || !available.length) {
				if (top.length < 2) continue;
				const from = pick(top);
				const to = pick(top.filter((id) => id !== from));
				const { mergeId } = await mergePeople(ctx, to, from, "owner");
				log.push(`merge(${named(from)}->${named(to)})`);
				names.set(mergeId, `M${log.length - options.questions}:${named(from)}>${named(to)}`);
			} else {
				const from = pick(available);
				await undoMergePeople(ctx, from, "owner");
				log.push(`undo(${named(from)})`);
			}
		} catch (error) {
			problems.push(`step ${step} threw ${String(error)}`);
			break;
		}
		await check(w, `after ${log.at(-1)}`);
	}
	// Undo every remaining merge.
	for (let guard = 0; guard < 100; guard++) {
		const all = await people();
		const available = undoable(all);
		if (!available.length) break;
		const from = pick(available);
		try {
			await undoMergePeople(ctx, from, "owner");
		} catch (error) {
			problems.push(`final undo(${named(from)}) threw ${String(error)}`);
			break;
		}
		log.push(`undo(${named(from)})`);
		await check(w, `after ${log.at(-1)}`);
	}
	await checkEnd(w);
	return { problems, log };
}

async function checkEnd({ questions, answered, rows, erased, qname, problems, named }: World) {
	const saved = await rows();
	if (erased.size) {
		const open = await ctx.db
			.selectFrom("review_item")
			.selectAll()
			.where("status", "=", "open")
			.execute();
		for (const row of open) {
			const text = JSON.stringify(row);
			if ([...erased].some((id) => text.includes(id)))
				problems.push(`end: open row ${qname(row.id)} names a deleted person`);
		}
	}
	for (const q of questions) {
		const row = saved.get(q.id);
		const prior = answered.get(q.id);
		if (prior) {
			// The owner can answer on a keeper who is later split off and erased (seed 2026).
			const compared = JSON.parse(prior.payload_json).personIds as string[];
			if (compared.some((id) => erased.has(id))) {
				if (row) problems.push(`end: answer ${qname(q.id)} survived deletion of a compared person`);
				continue;
			}
			if (JSON.stringify(row) !== JSON.stringify(prior))
				problems.push(
					`end: answered ${qname(q.id)} changed: ${named(JSON.stringify({ s: row?.status, p: row?.payload_json, r: row?.resolution_json }))}`,
				);
			continue;
		}
		if (erased.has(q.a) || erased.has(q.b)) continue;
		if (!row) {
			problems.push(`end: ${qname(q.id)} missing`);
			continue;
		}
		if (JSON.stringify(row) !== JSON.stringify(q.original))
			problems.push(
				`end: ${qname(q.id)} ${row.status} ${named(row.subject_key)} ${named(row.payload_json)} res=${named(row.resolution_json ?? "")}`,
			);
	}
}

const trace = process.env.MYNETWORK_REVIEW_FUZZ_TRACE === "1";
const noMid = process.env.MYNETWORK_REVIEW_FUZZ_NO_MID === "1";
const runs = Number(process.env.MYNETWORK_REVIEW_FUZZ_RUNS ?? 40);
const base = Number(process.env.MYNETWORK_REVIEW_FUZZ_SEED ?? 1);
const options: Options = {
	people: Number(process.env.MYNETWORK_REVIEW_FUZZ_PEOPLE ?? 5),
	questions: Number(process.env.MYNETWORK_REVIEW_FUZZ_QUESTIONS ?? 3),
	steps: Number(process.env.MYNETWORK_REVIEW_FUZZ_STEPS ?? 8),
	answers: process.env.MYNETWORK_REVIEW_FUZZ_ANSWERS !== "0",
	erase: process.env.MYNETWORK_REVIEW_FUZZ_ERASE !== "0",
};

it("fuzz duplicate questions through merges and undos", async () => {
	expect(runs).toBeGreaterThan(0);
	expect(options.questions).toBeGreaterThan(0);
	expect(options.questions).toBeLessThanOrEqual((options.people * (options.people - 1)) / 2);
	const failures: string[] = [];
	for (let seed = base; seed < base + runs; seed++) {
		const { problems, log } = await world(seed, options);
		if (problems.length)
			failures.push(`seed ${seed}\n  ops: ${log.join(" ")}\n  ${problems.join("\n  ")}`);
	}
	if (process.env.MYNETWORK_REVIEW_FUZZ_SUMMARY)
		print(`Seeds ${base}–${base + runs - 1}: ${failures.length} failures in ${runs} histories`);
	expect(failures).toEqual([]);
}, 600_000);

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cardContact, draft, draftIdentity } from "../../../test/helpers/drafts.ts";
import { runDuplicateScan } from "../../../test/helpers/duplicate-scan.ts";
import { contact, identity, person } from "../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import type { PersonEdit } from "../../shared/edit.ts";
import { type MatchReason, reviewSubject } from "../../shared/review.ts";
import type { AppContext } from "../context.ts";
import { findPersonCandidates, probeFromDetail, probeFromDraft, worthAsking } from "./dedupe.ts";
import { loadPersonDetails } from "./people-read.ts";
import { applyPersonEdit } from "./person-edit.ts";
import { closeReviewItems, listReviewItems } from "./review.ts";

const REGION = { defaultRegion: "TW" } as const;

describe("finding people who may be the same person", () => {
	let runtime: TestRuntime;
	let ctx: AppContext;

	beforeEach(async () => {
		runtime = await createTestRuntime();
		ctx = runtime.ctx;
	});
	afterEach(async () => {
		await runtime.dispose();
	});

	const save = async (edit: PersonEdit) =>
		(
			await ctx.db.transaction().execute((tx) =>
				applyPersonEdit(tx, ctx.now().toISOString(), null, edit, {
					actor: "owner",
					action: "create",
					defaultRegion: "TW",
				}),
			)
		).personId;
	const openPairs = async () =>
		(await listReviewItems(ctx.db, { status: "open", limit: 50 })).items.filter(
			(item) => item.kind === "duplicate_person",
		);

	it("recognises the same e-mail address and the same mobile number however they are written", async () => {
		const byMail = await save(
			person({ local: "林小美" }, { contacts: [contact("email", "May.Lin@Example.com")] }),
		);
		const byMobile = await save(
			person({ local: "陳志明" }, { contacts: [contact("mobile", "0912-345-678")] }),
		);
		const candidates = await findPersonCandidates(
			ctx.db,
			probeFromDraft(
				draft({ latin: "Someone Else" }, [], {
					sharedContacts: [
						cardContact("email", "may.lin@example.com"),
						cardContact("mobile", "+886 912 345 678"),
					],
				}),
			),
			REGION,
		);
		expect(candidates).toEqual([
			{ personId: byMail, reasons: ["email"], faceSimilarity: null, score: 0.9 },
			{ personId: byMobile, reasons: ["mobile"], faceSimilarity: null, score: 0.85 },
		]);
	});

	it("rates a name alone below a name at the same organisation, whatever the legal form", async () => {
		const sameCompany = await save(
			person(
				{ local: "王大明", latin: "David Wang" },
				{ identities: [identity({ local: "範例科技股份有限公司" }, [{ local: "經理" }])] },
			),
		);
		const namesake = await save(
			person(
				{ local: "王大明" },
				{ identities: [identity({ local: "另一家貿易有限公司" }, [{ local: "業務" }])] },
			),
		);
		const candidates = await findPersonCandidates(
			ctx.db,
			probeFromDraft(
				draft({ local: "王大明" }, [draftIdentity({ local: "範例科技(股)公司" }, [])]),
			),
			REGION,
		);
		expect(candidates).toEqual([
			{
				personId: sameCompany,
				reasons: ["name", "name_and_organization"],
				faceSimilarity: null,
				score: 0.8,
			},
			{ personId: namesake, reasons: ["name"], faceSimilarity: null, score: 0.5 },
		]);
	});

	it.each([
		["張偉", "张伟"],
		["张伟", "張偉"],
	])("asks about %s and %s without merging either record", async (first, second) => {
		const saveAt = (local: string, company: string) =>
			save(person({ local }, { identities: [identity({ local: company }, [])] }));
		const a = await saveAt(first, "臺灣積體電路股份有限公司");
		const b = await saveAt(second, "台湾积体电路");
		expect(await runDuplicateScan(ctx)).toMatchObject({ state: "done", scanned: 2, opened: 1 });
		expect(await openPairs()).toMatchObject([
			{
				payload: {
					scope: "pair",
					personIds: [a, b].sort(),
					reasons: ["name", "name_and_organization"],
				},
			},
		]);
		expect(await loadPersonDetails(ctx.db, [a, b])).toMatchObject([
			{ status: "active", name: { local: first } },
			{ status: "active", name: { local: second } },
		]);
	});

	it.each([
		["臺", "台"],
		["台", "臺"],
	])("proposes the same name at %s灣 and %s灣 in either direction", async (stored, printed) => {
		const personId = await save(
			person(
				{ local: "雲測星" },
				{ identities: [identity({ local: `${stored}灣紙鳶測試社` }, [])] },
			),
		);
		const probe = probeFromDraft(
			draft({ local: "雲測星" }, [draftIdentity({ local: `${printed}灣紙鳶測試社` }, [])]),
		);
		expect(await findPersonCandidates(ctx.db, probe, REGION)).toMatchObject([
			{ personId, reasons: ["name", "name_and_organization"] },
		]);
	});

	it("matches a Latin name printed in the other order", async () => {
		const stored = await save(person({ latin: "David Wang" }));
		for (const printed of ["WANG David", "Wang, David", "david  wang"]) {
			const candidates = await findPersonCandidates(
				ctx.db,
				probeFromDraft(draft({ latin: printed }, [])),
				REGION,
			);
			expect(candidates.map((candidate) => candidate.personId)).toEqual([stored]);
		}
		expect(
			await findPersonCandidates(
				ctx.db,
				probeFromDraft(draft({ latin: "David Wong" }, [])),
				REGION,
			),
		).toEqual([]);
	});

	it("adds a face match as one more reason and orders by the combined evidence", async () => {
		const faceOnly = await save(person({ local: "張三" }));
		const nameAndFace = await save(person({ local: "李四" }));
		const candidates = await findPersonCandidates(
			ctx.db,
			probeFromDraft(draft({ local: "李四" }, [])),
			{
				...REGION,
				faceMatches: new Map([
					[faceOnly, 0.62],
					[nameAndFace, 0.7],
				]),
			},
		);
		expect(candidates).toEqual([
			{ personId: nameAndFace, reasons: ["face", "name"], faceSimilarity: 0.7, score: 0.85 },
			{ personId: faceOnly, reasons: ["face"], faceSimilarity: 0.62, score: 0.62 },
		]);
	});

	it("never offers a record as its own duplicate, nor one that was merged away", async () => {
		const kept = await save(
			person({ local: "趙六" }, { contacts: [contact("email", "six@example.com")] }),
		);
		const merged = await save(
			person({ local: "趙六" }, { contacts: [contact("email", "six@example.com")] }),
		);
		await ctx.db
			.updateTable("person")
			.set({ status: "merged", merged_into: kept })
			.where("id", "=", merged)
			.execute();
		const [detail] = await loadPersonDetails(ctx.db, [kept]);
		if (detail === undefined) throw new Error("person not found");
		expect(await findPersonCandidates(ctx.db, probeFromDetail(detail), REGION)).toEqual([]);
	});

	it("holds back a mild resemblance and a shared office line until they add up", () => {
		const candidate = (reasons: MatchReason[], faceSimilarity: number | null, score: number) => ({
			personId: "someone",
			reasons,
			faceSimilarity,
			score,
		});
		expect(worthAsking(candidate(["face"], 0.42, 0.42), 0.5)).toBe(false);
		expect(worthAsking(candidate(["face"], 0.5, 0.5), 0.5)).toBe(true);
		// The line is the owner's: lowered, the same face is asked about; raised, a closer one is not.
		expect(worthAsking(candidate(["face"], 0.42, 0.42), 0.4)).toBe(true);
		expect(worthAsking(candidate(["face"], 0.55, 0.55), 0.6)).toBe(false);
		expect(worthAsking(candidate(["phone"], null, 0.3), 0.5)).toBe(false);
		expect(worthAsking(candidate(["face", "phone"], 0.42, 0.594), 0.5)).toBe(true);
		expect(worthAsking(candidate(["name"], null, 0.5), 0.5)).toBe(true);
		expect(worthAsking(candidate(["email"], null, 0.9), 0.5)).toBe(true);
	});

	it("asks about a likely pair once, and not about colleagues who share an office line", async () => {
		const office = contact("phone", "(02) 2345-6789");
		const company = identity({ local: "範例科技股份有限公司" }, [{ local: "工程師" }], {
			contacts: [office],
		});
		const first = await save(person({ local: "王大明" }, { identities: [company] }));
		const second = await save(person({ local: "王大明" }, { identities: [company] }));
		const colleague = await save(person({ local: "林小美" }, { identities: [company] }));

		expect(await runDuplicateScan(ctx)).toMatchObject({ state: "done", scanned: 3, opened: 1 });
		const [pair] = await openPairs();
		expect(pair?.payload).toEqual({
			scope: "pair",
			personIds: [first, second].sort(),
			reasons: ["name", "name_and_organization", "phone"],
			faceSimilarity: null,
		});
		expect(JSON.stringify(pair?.payload)).not.toContain(colleague);

		// Scanning again asks nothing new, and an answer of "different people" is remembered.
		expect(await runDuplicateScan(ctx)).toMatchObject({ state: "done", scanned: 3, opened: 0 });
		expect(await openPairs()).toHaveLength(1);
		await closeReviewItems(
			ctx.db,
			ctx.now().toISOString(),
			{ kind: "duplicate_person", subjectKey: reviewSubject.duplicatePair(first, second) },
			"dismissed",
			{ answer: "different" },
		);
		expect(await runDuplicateScan(ctx)).toMatchObject({ state: "done", scanned: 3, opened: 0 });
		expect(await openPairs()).toHaveLength(0);
	});
});

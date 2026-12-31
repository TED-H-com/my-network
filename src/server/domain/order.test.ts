import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { draft, draftIdentity, relationship, wangFirstCard } from "../../../test/helpers/drafts.ts";
import { embedding, insertFace, insertPhoto } from "../../../test/helpers/faces.ts";
import { renderTestCard } from "../../../test/helpers/images.ts";
import { identity, person } from "../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { AnyOrder } from "../../../test/helpers/staging.ts";
import type { ConfirmRequest } from "../../shared/confirm.ts";
import type { PersonEdit } from "../../shared/edit.ts";
import type { CardDraft } from "../../shared/extraction.ts";
import type { AppContext } from "../context.ts";
import type { Db } from "../db/schema.ts";
import { createCard } from "./cards.ts";
import { confirmCard } from "./confirm.ts";
import { assignFace, getPersonPhoto } from "./faces.ts";
import { sweepUnreferencedBlobs } from "./lifecycle.ts";
import { getOrganization } from "./organizations.ts";
import { getPerson, savePerson } from "./people.ts";
import { refreshPersonSearch, snapshotPersonEdit } from "./people-read.ts";
import { listReviewItems, reviewQuerySchema } from "./review.ts";

/**
 * What is listed in an order has to come in that order from either database. Where a query asks
 * for none, each hands rows over as it finds them: SQLite as they were written, Postgres as they
 * lie on disk, where a row that was changed lies behind the others.
 *
 * The first two tests are things an owner does that make the two differ. The others read through
 * a database that uses all the freedom a query leaves it (`AnyOrder`), and read several times,
 * because such a database gets the order right by chance now and then.
 */
describe("the order of what is listed", () => {
	const READS = 5;
	let runtime: TestRuntime;
	let ctx: AppContext;
	/** The same records, read in any order the queries leave open. */
	let anyOrder: Db;
	let clock: number;

	beforeEach(async () => {
		clock = Date.parse("2026-12-26T09:00:00.000Z");
		runtime = await createTestRuntime({}, { now: () => new Date(clock) });
		ctx = runtime.ctx;
		anyOrder = ctx.db.withPlugin(new AnyOrder());
	});
	afterEach(async () => {
		await runtime.dispose();
	});

	const at = () => new Date(clock).toISOString();
	const tick = () => {
		clock += 60_000;
	};
	const add = async (name: string, extra: Partial<PersonEdit> = {}) =>
		(
			await savePerson(
				ctx,
				null,
				{ edit: person({ local: name }, extra), baseUpdatedAt: null },
				"owner",
			)
		).id;
	const confirm = async (cardDraft: CardDraft, personId: string | null = null) => {
		const card = await createCard(ctx, { front: await renderTestCard() });
		const request: ConfirmRequest = {
			draft: cardDraft,
			personId,
			baseUpdatedAt: null,
			isSelf: false,
			relationship: relationship(),
			faceIds: [],
		};
		const result = await confirmCard(ctx, card.id, request, "owner");
		tick();
		return result;
	};
	const facesIn = async (photoId: string, axes: readonly number[]): Promise<string[]> => {
		const faces: string[] = [];
		for (const axis of axes) {
			faces.push(await insertFace(ctx, embedding({ [axis]: 1 }), { photoId }));
		}
		return faces;
	};
	const firstOf = (ids: readonly string[]): string => {
		const [first] = ids;
		if (first === undefined) throw new Error("nothing was made");
		return first;
	};
	/** What `read` gives when it is asked `READS` times over. */
	const repeatedly = async <T>(read: () => Promise<T>): Promise<T[]> => {
		const seen: T[] = [];
		for (let i = 0; i < READS; i++) seen.push(await read());
		return seen;
	};
	const always = <T>(value: T): T[] => Array.from({ length: READS }, () => value);

	it("keeps the faces of a photo in the order they were found when one is given to a person", async () => {
		const lin = await add("林雅婷");
		const photoId = await insertPhoto(ctx);
		const faces = await facesIn(photoId, [1, 2, 3]);
		const listed = async () => (await getPersonPhoto(ctx.db, photoId)).faces.map((face) => face.id);
		expect(await listed()).toEqual(faces);

		// Postgres writes a changed row anew, behind the others, and reads it there from then on.
		await ctx.db
			.transaction()
			.execute((tx) => assignFace(tx, at(), firstOf(faces), lin, { actor: "owner" }));
		expect(await listed()).toEqual(faces);
		// The photo is hers now, and is listed with her in the same order.
		const hers = (await getPerson(ctx.db, lin)).photos;
		expect(hers.map((photo) => photo.faces.map((face) => face.id))).toEqual([faces]);
	});

	it("keeps the roles a card shows in one order when a link is taken away and put back", async () => {
		const wang = await confirm(wangFirstCard());
		const roles = wang.identityIds.toSorted();
		expect(roles).toHaveLength(2);
		const shown = async () =>
			(await getPerson(ctx.db, wang.personId)).cards.map((card) => card.identityIds);
		expect(await shown()).toEqual([roles]);

		// Afterwards the link of the older role is the one written last. SQLite reads the links
		// role by role all the same, Postgres as they were written.
		for (const cardIds of [[], [wang.cardId]]) {
			const edit = await snapshotPersonEdit(ctx.db, wang.personId);
			if (edit === null) throw new Error("the person is gone");
			const identities = edit.identities.map((role) =>
				role.id === roles[0] ? { ...role, cardIds } : role,
			);
			await savePerson(
				ctx,
				wang.personId,
				{ edit: { ...edit, identities }, baseUpdatedAt: null },
				"owner",
			);
			tick();
		}
		expect(await shown()).toEqual([roles]);
	});

	it("lists the faces of a photo as they were found, however the rows are read", async () => {
		const lin = await add("林雅婷");
		const photoId = await insertPhoto(ctx, { personId: lin });
		const faces = await facesIn(photoId, [1, 2, 3, 4, 5]);
		expect(
			await repeatedly(async () =>
				(await getPersonPhoto(anyOrder, photoId)).faces.map((face) => face.id),
			),
		).toEqual(always(faces));
		expect(
			await repeatedly(async () =>
				(await getPerson(anyOrder, lin)).photos.map((photo) => photo.faces.map((face) => face.id)),
			),
		).toEqual(always([faces]));
	});

	it("lists the roles a card shows oldest first, however the rows are read", async () => {
		const chen = await confirm(
			draft(
				{ local: "陳志明" },
				["甲", "乙", "丙", "丁"].map((name) =>
					draftIdentity({ local: `${name}股份有限公司` }, [{ local: "董事" }]),
				),
			),
		);
		const roles = chen.identityIds.toSorted();
		expect(roles).toHaveLength(4);
		expect(
			await repeatedly(async () =>
				(await getPerson(anyOrder, chen.personId)).cards.map((card) => card.identityIds),
			),
		).toEqual(always([roles]));
	});

	it("lists the members of an organisation by the age of their roles, those who hold one now first", async () => {
		const members: string[] = [];
		for (const [name, isCurrent] of [
			["甲", true],
			["乙", false],
			["丙", true],
			["丁", true],
			["戊", false],
			["己", true],
		] as const) {
			const role = identity({ local: "範例科技" }, [{ local: "工程師" }], { isCurrent });
			members.push(await add(name, { identities: [role] }));
		}
		const [a, b, c, d, e, f] = members;
		const organization = (await getPerson(ctx.db, firstOf(members))).identities[0]?.organization;
		if (organization == null) throw new Error("the organisation is missing");
		expect(
			await repeatedly(async () =>
				(await getOrganization(anyOrder, organization.id)).members.map(
					(member) => member.person.id,
				),
			),
		).toEqual(always([a, c, d, f, b, e]));
	});

	it("asks about lookalike faces in the order the faces were found", async () => {
		const asked = async () =>
			(
				await listReviewItems(
					ctx.db,
					reviewQuerySchema.parse({ status: "open", kind: "face_match" }),
				)
			).items.map((item) => item.payload.faceId);
		const expected: string[] = [];
		for (const [axis, name] of [
			[1, "林雅婷"],
			[2, "陳志明"],
		] as const) {
			const personId = await add(name);
			const lookalikes: string[] = [];
			for (let i = 0; i < 5; i++) lookalikes.push(await insertFace(ctx, embedding({ [axis]: 1 })));
			const confirmed = await insertFace(ctx, embedding({ [axis]: 1 }));
			tick();
			await anyOrder
				.transaction()
				.execute((tx) => assignFace(tx, at(), confirmed, personId, { actor: "owner" }));
			// The questions are listed newest first.
			expected.unshift(...lookalikes.toReversed());
			expect(await asked()).toEqual(expected);
		}
	});

	it("writes what a person is found by from their cards in the order the cards came", async () => {
		const words = ["alpha", "bravo", "charlie", "delta"];
		const wang = await confirm(draft({ local: "王大明" }, [], { otherText: [firstOf(words)] }));
		for (const word of words.slice(1)) {
			await confirm(draft({ local: "王大明" }, [], { otherText: [word] }), wang.personId);
		}
		const written = async () => {
			await refreshPersonSearch(anyOrder, wang.personId);
			const { search_text } = await ctx.db
				.selectFrom("person")
				.select("search_text")
				.where("id", "=", wang.personId)
				.executeTakeFirstOrThrow();
			return search_text.split("\n").filter((line) => words.includes(line));
		};
		expect(await repeatedly(written)).toEqual(always(words));
	});

	it("reads a union whose parts were built as queries of their own", async () => {
		const people = [await add("Ada"), await add("Grace")];
		const ids = anyOrder.selectFrom("person").select("id").where("id", "in", people);
		const rows = await anyOrder
			.selectFrom("person")
			.select("id")
			.where("id", "in", people)
			.unionAll(ids)
			.execute();
		expect(rows.map((row) => row.id).sort()).toEqual([...people, ...people].sort());
		// The sweep asks through such a union which pictures an undo can still put back.
		expect(await sweepUnreferencedBlobs({ ...ctx, db: anyOrder })).toEqual({ blobs: 0, bytes: 0 });
	});
});

import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import pg from "pg";

/**
 * A Supabase project the tests may use, the local one of `supabase start` for instance:
 * `MYNETWORK_TEST_SUPABASE_URL` (its API address) and `MYNETWORK_TEST_SUPABASE_SERVICE_KEY` (the
 * secret key, or the service-role JWT of an older project), and for the tests that keep records
 * there as well, `MYNETWORK_TEST_SUPABASE_DB_URL` (its Postgres, directly). Each test makes
 * buckets, schemas and accounts of its own and removes them; nothing that was there is touched.
 */
export interface TestSupabase {
	url: string;
	serviceKey: string;
	/** Null when no database was given: Storage and Auth only. */
	dbUrl: string | null;
}

function setting(name: string): string | null {
	const value = process.env[name]?.trim() || null;
	if (value === null && process.env.MYNETWORK_REQUIRE_SUPABASE === "1") {
		throw new Error(`Missing ${name}. Run npm run test:supabase:up and npm run test:supabase.`);
	}
	return value;
}

const url = setting("MYNETWORK_TEST_SUPABASE_URL");
const serviceKey = setting("MYNETWORK_TEST_SUPABASE_SERVICE_KEY");
const dbUrl = setting("MYNETWORK_TEST_SUPABASE_DB_URL");

export const TEST_SUPABASE: TestSupabase | null =
	url === null || serviceKey === null ? null : { url, serviceKey, dbUrl };

type Project = Pick<TestSupabase, "url" | "serviceKey">;

/** The project as the holder of its service key sees it: every bucket, every account. */
export function supabaseAdmin(project: Project): SupabaseClient {
	return createClient(project.url, project.serviceKey, {
		auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
	});
}

/** The path of every object in a bucket, sorted, as Storage itself lists them. */
export async function objectPaths(project: Project, bucket: string): Promise<string[]> {
	const objects = supabaseAdmin(project).storage.from(bucket);
	const paths: string[] = [];
	let cursor: string | undefined;
	do {
		const { data, error } = await objects.listV2({
			limit: 500,
			with_delimiter: false,
			sortBy: { column: "name", order: "asc" },
			...(cursor === undefined ? {} : { cursor }),
		});
		if (error !== null) throw new Error(`Cannot list bucket ${bucket}: ${error.message}`);
		paths.push(...data.objects.map((object) => object.key ?? object.name));
		cursor = data.hasNext ? data.nextCursor : undefined;
	} while (cursor !== undefined);
	return paths;
}

/** Removes buckets with everything in them. One that was never created is not an error. */
export async function removeBuckets(project: Project, buckets: readonly string[]): Promise<void> {
	const { storage } = supabaseAdmin(project);
	for (const bucket of buckets) {
		for (;;) {
			const { data } = await storage.from(bucket).listV2({ limit: 500, with_delimiter: false });
			const paths = (data?.objects ?? []).map((object) => object.key ?? object.name);
			if (paths.length === 0) break;
			await storage.from(bucket).remove(paths);
		}
		await storage.deleteBucket(bucket);
	}
}

/** Runs one statement on the project's Postgres, on a connection of its own. */
export async function queryPostgres<Row extends pg.QueryResultRow>(
	dbUrl: string,
	text: string,
	values: readonly unknown[] = [],
): Promise<Row[]> {
	const client = new pg.Client({ connectionString: dbUrl });
	await client.connect();
	try {
		return (await client.query<Row>(text, [...values])).rows;
	} finally {
		await client.end();
	}
}

/** Drops schemas with everything in them. One that was never created is not an error. */
export async function dropSchemas(dbUrl: string, schemas: readonly string[]): Promise<void> {
	for (const schema of schemas) {
		await queryPostgres(dbUrl, `drop schema if exists "${schema}" cascade`);
	}
}

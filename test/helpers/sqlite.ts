import SqliteDatabase from "better-sqlite3";

/** Hold the file's write lock as another process would. Closing rolls back the transaction. */
export async function withSqliteWriter(file: string, run: () => Promise<void>, holdMs?: number) {
	const other = new SqliteDatabase(file, { fileMustExist: true });
	let release: NodeJS.Timeout | undefined;
	try {
		other.exec("begin immediate");
		if (holdMs !== undefined) release = setTimeout(() => other.exec("rollback"), holdMs);
		const start = performance.now();
		await run();
		return performance.now() - start;
	} finally {
		clearTimeout(release);
		other.close();
	}
}

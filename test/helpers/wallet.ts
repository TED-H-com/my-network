import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import SqliteDatabase from "better-sqlite3";
import { ZipFile } from "yazl";

export function walletZip(entries: [string, Buffer | string][], compress = false) {
	const zip = new ZipFile();
	const bytes = buffer(zip.outputStream);
	for (const [name, value] of entries) {
		if (name.endsWith("/")) zip.addEmptyDirectory(name);
		else zip.addBuffer(Buffer.from(value), name, { compress });
	}
	zip.end();
	return bytes;
}

/** Refuse a contact write in the disposable SQLite installation after the preview passed. */
export function refuseWalletContacts(dataDir: string) {
	const db = new SqliteDatabase(join(dataDir, "my-network.db"), { fileMustExist: true });
	try {
		db.exec(`CREATE TRIGGER refuse_contact BEFORE INSERT ON person
			BEGIN SELECT RAISE(ABORT, 'Contact write refused'); END`);
	} finally {
		db.close();
	}
}

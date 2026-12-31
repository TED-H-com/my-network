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

/** Exercise all three commit boundaries in a disposable SQLite installation. */
export function mixedWalletFailures(dataDir: string) {
	const db = new SqliteDatabase(join(dataDir, "my-network.db"), { fileMustExist: true });
	try {
		db.exec(`CREATE TRIGGER fail_inserts BEFORE INSERT ON person
			WHEN NEW.name_latin LIKE 'Refused %'
			BEGIN SELECT RAISE(ABORT, 'Private test text'); END;
			CREATE TRIGGER fail_parts BEFORE UPDATE OF family_latin ON person
			WHEN NEW.family_latin = 'Fictional'
			BEGIN SELECT RAISE(ABORT, 'Private test text'); END;`);
	} finally {
		db.close();
	}
	return [
		...Array.from({ length: 200 }, (_, i) => ({ fn: `Refused Example ${i}` })),
		{ fn: "Refused Draft", originalImageFile: "images/card-1.png", timestamp: 1 },
		{
			nameEn: "Test Fictional",
			surnameEn: "Fictional",
			givenNameEn: "Test",
			originalImageFile: "images/card-1.png",
			timestamp: 2,
		},
		{ fn: "Successful Example" },
	];
}

export function allowWalletInserts(dataDir: string) {
	const db = new SqliteDatabase(join(dataDir, "my-network.db"), { fileMustExist: true });
	try {
		db.exec("DROP TRIGGER fail_inserts");
	} finally {
		db.close();
	}
}

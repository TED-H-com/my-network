import { buffer } from "node:stream/consumers";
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

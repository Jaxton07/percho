import assert from "node:assert/strict";
import { normalize } from "node:path";
import { extractFile, listPackage } from "@electron/asar";

export function asarEntries(archive) {
	return listPackage(archive).map((name) => name.replaceAll("\\", "/").replace(/^\//, ""));
}

export function verifyAsarDependency(archive, entries, file, expectedVersion) {
	const copies = entries.filter((entry) => entry === file || entry.endsWith(`/${file}`));
	assert.ok(copies.length, `Missing packaged SDK dependency ${file}`);
	return copies.map((entry) => {
		// ASAR's index traversal consumes the host path separator, even though
		// the listing above uses portable paths for comparisons and diagnostics.
		const { version } = JSON.parse(extractFile(archive, normalize(entry)).toString("utf8"));
		assert.equal(version, expectedVersion, `Packaged ${entry}`);
		return { entry, version };
	});
}

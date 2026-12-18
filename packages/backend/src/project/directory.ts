import { constants } from "node:fs";
import { access, opendir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

/** User-entered project directories are literal paths, never Markdown/URL/shell expressions. */
export async function validateProjectDirectory(path: string): Promise<string> {
	if (typeof path !== "string" || !isAbsolute(path) || path.includes("\0"))
		throw new Error("Enter an absolute project directory");
	const canonical = await realpath(path);
	if (!(await stat(canonical)).isDirectory()) throw new Error("Project path must be a directory");
	await access(canonical, constants.R_OK | constants.X_OK);
	return canonical;
}

/** List only a bounded number of directory entries and return literal child paths. */
export async function listProjectDirectories(path?: string): Promise<{
	path: string;
	directories: { name: string; path: string }[];
	truncated: boolean;
}> {
	const canonical = await validateProjectDirectory(path === undefined ? homedir() : path);
	const directories: { name: string; path: string }[] = [];
	let scanned = 0;
	let bytes = 0;
	let truncated = false;
	const dir = await opendir(canonical);
	for await (const entry of dir) {
		if (++scanned > 2000) {
			truncated = true;
			break;
		}
		if (entry.name.startsWith(".")) continue;
		const child = join(canonical, entry.name);
		let isDirectory = entry.isDirectory();
		if (entry.isSymbolicLink()) {
			try {
				isDirectory = (await stat(child)).isDirectory();
			} catch (error) {
				if (["ENOENT", "ENOTDIR", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "")) continue;
				throw error;
			}
		}
		if (!isDirectory) continue;
		const size = Buffer.byteLength(JSON.stringify({ name: entry.name, path: child }));
		if (directories.length >= 500 || bytes + size > 256 * 1024) {
			truncated = true;
			break;
		}
		bytes += size;
		directories.push({ name: entry.name, path: child });
	}
	directories.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	return { path: canonical, directories, truncated };
}

/** Check selected file references at send time; this never reads their contents or substitutes local files. */
export async function validateProjectReference(path: string, cwd: string): Promise<void> {
	const target = resolve(cwd, path);
	const info = await stat(target);
	await access(target, constants.R_OK | (info.isDirectory() ? constants.X_OK : 0));
}

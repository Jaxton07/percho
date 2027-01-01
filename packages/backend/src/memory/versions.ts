import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readdir, readFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import type { InlineExtension } from "@earendil-works/pi-coding-agent";

const run = promisify(execFile);
async function git(cwd: string, ...args: string[]) {
	const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
	const result = await run(
		"git",
		[
			"--literal-pathspecs",
			"-c",
			"user.name=Percho",
			"-c",
			"user.email=memory@percho.local",
			"-c",
			"commit.gpgsign=false",
			...args,
		],
		{ cwd, env, encoding: "utf8" },
	);
	return result.stdout.trimEnd();
}
export async function ensureGit(directory: string) {
	try {
		const stat = await lstat(join(directory, ".git")).catch(() => undefined);
		if (!stat) await git(directory, "init", "-q");
		else if (!stat.isDirectory()) return false;
		return resolve(await git(directory, "rev-parse", "--show-toplevel")) === resolve(directory);
	} catch {
		return false;
	}
}
export async function digest(file: string) {
	try {
		return createHash("sha256")
			.update(await readFile(file))
			.digest("hex");
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return "";
		throw e;
	}
}
async function documents(directory: string, root = directory, map = new Map<string, string>()) {
	for (const item of await readdir(directory, { withFileTypes: true })) {
		if (item.name.startsWith(".")) continue;
		const file = join(directory, item.name);
		if (item.isDirectory()) await documents(file, root, map);
		else if (item.isFile() && item.name.endsWith(".md")) map.set(relative(root, file), await digest(file));
	}
	return map;
}
export async function snapshot(directory: string, message: string, include?: string[]) {
	const status = await git(
		directory,
		"-c",
		"status.renames=false",
		"status",
		"--porcelain=v1",
		"-z",
		"--untracked-files=all",
	);
	const paths = status
		.split("\0")
		.map((line) => line.slice(3))
		.filter(
			(path) =>
				path.endsWith(".md") &&
				!path.split("/").some((p) => p.startsWith(".")) &&
				(!include || include.some((item) => item.replaceAll("\\", "/") === path)),
		);
	if (!paths.length) {
		if (include?.length) {
			const subject = await git(directory, "log", "-1", "--format=%s");
			if (subject === message) return git(directory, "rev-parse", "HEAD");
		}
		return;
	}
	await git(directory, "add", "-A", "--", ...paths);
	await git(directory, "commit", "--only", "-q", "-m", message, "--", ...paths);
	return git(directory, "rev-parse", "HEAD");
}

// Track document versions across the model's read/think/write gap. Never roll back an external edit.
export async function watchDocuments(directory: string, beforeWrite: (path: string) => Promise<void>) {
	const before = await documents(directory);
	const expected = new Map(before);
	let conflict: string | undefined;
	const failedWrites = new Set<string>();
	const paths = new Map<string, string>();
	const extension: InlineExtension = {
		name: "memory-edits",
		factory(pi) {
			pi.on("tool_call", async (e) => {
				if (e.toolName !== "edit" && e.toolName !== "write") return;
				const file = resolve(directory, String(e.input.path));
				const path = relative(directory, file);
				if (conflict) return { block: true, reason: conflict };
				if ((expected.get(path) ?? "") !== (await digest(file))) {
					conflict = `Concurrent edit. Review ${path}`;
					return { block: true, reason: conflict };
				}
				await beforeWrite(path);
				paths.set(e.toolCallId, path);
			});
			pi.on("tool_result", async (e) => {
				const path = paths.get(e.toolCallId);
				if (path === undefined) return;
				if (e.isError) {
					// An edit may miss its target without changing the file. A retry must
					// pass the same version check, and only success on this file clears it.
					failedWrites.add(path);
					return;
				}
				expected.set(path, await digest(join(directory, path)));
				failedWrites.delete(path);
			});
		},
	};
	return {
		extension,
		async changes() {
			if (conflict) throw new Error(conflict);
			if (failedWrites.size) throw new Error(`Write failed. Review ${[...failedWrites].join(", ")}`);
			const changed: string[] = [];
			for (const path of new Set(paths.values())) {
				const after = await digest(join(directory, path));
				if (after !== expected.get(path)) throw new Error(`External edit. Review ${path}`);
				if (after !== before.get(path)) changed.push(path);
			}
			return changed;
		},
	};
}

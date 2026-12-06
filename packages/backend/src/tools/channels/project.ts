import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { isAbsolute, relative } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

/** Resolve the worktree root without inheriting Git's repository overrides. */
export async function resolveChannelProject(cwd: string, boundRoot?: string): Promise<string> {
	const current = await realpath(cwd);
	const env = { ...process.env };
	for (const key of Object.keys(env)) if (key.toUpperCase().startsWith("GIT_")) delete env[key];
	env.LC_ALL = "C";
	let root: string | undefined;
	try {
		const result = await exec("git", ["rev-parse", "--show-toplevel"], {
			cwd: current,
			env,
			shell: false,
			timeout: 5000,
			windowsHide: true,
		});
		root = await realpath(result.stdout.trim());
	} catch (error) {
		// Only Git's explicit non-repository response permits a fallback.
		const failure = error as { code?: unknown; stderr?: unknown };
		if (
			failure.code !== 128 ||
			typeof failure.stderr !== "string" ||
			!(
				/^fatal: not a git repository(?: \(or any of the parent directories\): \.git)?\s*$/i.test(
					failure.stderr,
				) ||
				/^fatal: not a git repository \(or any parent up to mount point [^\r\n]+\)\r?\nStopping at filesystem boundary \(GIT_DISCOVERY_ACROSS_FILESYSTEM not set\)\.\s*$/i.test(
					failure.stderr,
				)
			)
		)
			throw error;
	}
	if (root) return root;
	if (!boundRoot) return current;
	const bound = await realpath(boundRoot);
	const rel = relative(bound, current);
	if (rel === ".." || rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) || isAbsolute(rel)) {
		throw new Error("Channel project root does not contain cwd");
	}
	return bound;
}

/** Detect missing local Git or unconfigured macOS Command Line Tools without masking path or repo errors. */
export function isGitUnavailableError(error: unknown): boolean {
	if (!error || typeof error !== "object") return false;
	const failure = error as {
		code?: unknown;
		syscall?: unknown;
		stderr?: unknown;
		message?: unknown;
	};
	if (failure.code === "ENOENT" || failure.code === "EACCES") {
		if (typeof failure.syscall === "string") return failure.syscall.startsWith("spawn");
		return typeof failure.message === "string" && /\bspawn\s+git(?:\.exe)?\b/i.test(failure.message);
	}
	if (typeof failure.code === "number" && failure.code !== 0) {
		if (typeof failure.stderr === "string" && /^\s*fatal:/i.test(failure.stderr)) return false;
		const detail = [failure.stderr, failure.message]
			.filter((part): part is string => typeof part === "string")
			.join("\n");
		return (
			/xcode-select|developer tools|invalid active developer path|xcrun:\s*error:/i.test(detail) ||
			/command not found.*git|\bgit:\s*command not found/i.test(detail)
		);
	}
	return false;
}

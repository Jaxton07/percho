import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);

/** Cwd determines the repository; inherited shell/extension overrides cannot redirect UI actions. */
async function git(cwd: string, args: string[], timeout = 5000): Promise<string> {
	const env = { ...process.env };
	for (const key of [
		"GIT_DIR",
		"GIT_WORK_TREE",
		"GIT_COMMON_DIR",
		"GIT_INDEX_FILE",
		"GIT_OBJECT_DIRECTORY",
		"GIT_ALTERNATE_OBJECT_DIRECTORIES",
		"GIT_NAMESPACE",
	])
		delete env[key];
	env.LC_ALL = "C";
	delete env.LANGUAGE;
	try {
		return (
			await exec("git", args, { cwd, env, timeout, maxBuffer: 1024 * 1024, windowsHide: true })
		).stdout.trim();
	} catch (error) {
		const failure = error as Error & { stderr?: string; code?: string | number };
		if (failure.code === "ENOENT" || failure.code === "EACCES") {
			const info = await stat(cwd);
			if (!info.isDirectory()) {
				throw Object.assign(new Error(`Working directory is not a directory: ${cwd}`), {
					code: "ENOTDIR",
				});
			}
			throw Object.assign(new Error("Git unavailable"), { code: failure.code });
		}
		const message = failure.stderr?.trim() || failure.message;
		// Git 不可用（macOS 未装 Xcode 命令行工具 / shell 包装器找不到 git）：统一报「Git unavailable」
		// 排除以 fatal: 开头的真实 Git 仓库报错，避免路径含 "developer tools" 等字样时误判
		if (
			!/^\s*fatal:/i.test(message) &&
			(/xcode-select|developer tools|invalid active developer path|xcrun:\s*error:/i.test(message) ||
				/command not found.*git|\bgit:\s*command not found/i.test(message))
		) {
			throw Object.assign(new Error("Git unavailable"), { code: failure.code });
		}
		throw Object.assign(new Error(message), { code: failure.code });
	}
}

export async function getGitBranch(cwd: string): Promise<string | null> {
	try {
		try {
			return await git(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
		} catch (error) {
			if ((error as { code?: number }).code !== 1) throw error;
			return (await git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"])) || null;
		}
	} catch (error) {
		if (error instanceof Error && /not a git repository/i.test(error.message)) return null;
		throw error;
	}
}
export async function listGitBranches(cwd: string): Promise<{ current: string | null; branches: string[] }> {
	try {
		const names = await git(cwd, ["for-each-ref", "--format=%(refname:short)", "refs/heads/"]);
		return { current: await getGitBranch(cwd), branches: names.split("\n").filter(Boolean) };
	} catch (error) {
		if (error instanceof Error && /not a git repository/i.test(error.message))
			return { current: null, branches: [] };
		throw error;
	}
}
export async function checkoutBranch(cwd: string, branch: string): Promise<string> {
	if (
		typeof branch !== "string" ||
		!branch ||
		branch === "HEAD" ||
		branch.startsWith("-") ||
		branch.length > 4096 ||
		branch.includes("\0")
	)
		throw new Error("Invalid local branch name");
	await git(cwd, ["check-ref-format", `refs/heads/${branch}`]);
	await git(cwd, ["show-ref", "--verify", `refs/heads/${branch}`]);
	// Never guess, reset, clean, or remove locks; Git reports conflicting work directly.
	await git(cwd, ["checkout", "--no-guess", branch, "--"], 15000);
	return (await getGitBranch(cwd)) ?? branch;
}

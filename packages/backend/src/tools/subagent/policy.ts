import { homedir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { PermissionMode } from "@percho/shared";
import { collectBashCandidates, splitShellSegments } from "../../permissions/bash-chain";
import { patternMatchesToolCall } from "../../permissions/pattern";

export const PROTECTED_STATE_FILENAMES = [
	"permissions.json",
	"auth.json",
	"model-prefs.json",
	"workspaces.json",
] as const;

export interface SubagentPolicy {
	agentDir: string;
	deny: readonly string[];
	permissionMode?: PermissionMode;
}

// 与权限模式键相同：工具名，或「工具名: 通配文本」。通配只支持 * / ?，其余为字面。
export function isDenyPattern(value: unknown): value is string {
	return typeof value === "string" && /^[\w-]+(?:: [^\r\n]+)?$/.test(value);
}

export function subagentPermissionMode(parent: PermissionMode, declared?: PermissionMode): PermissionMode {
	return parent === "default" ? "default" : (declared ?? "fullAccess");
}

/** Bash removes escaped newlines outside single quotes before recognizing command words. */
function joinShellLines(command: string): string {
	let quote: string | undefined;
	let result = "";
	for (let index = 0; index < command.length; index++) {
		const char = command[index];
		if (char === "\\" && quote !== "'") {
			if (command[index + 1] === "\n") index++;
			else result += char + (command[++index] ?? "");
			continue;
		}
		if ((char === "'" && quote !== '"') || (char === '"' && quote !== "'"))
			quote = quote === char ? undefined : char;
		result += char;
	}
	return result;
}

const SHELL_COMMAND_PREFIXES = new Set([
	"(",
	"{",
	"!",
	"if",
	"then",
	"else",
	"elif",
	"while",
	"until",
	"do",
	"time",
]);

/** Skip ordinary shell dispatch syntax, without searching words inside a command's arguments. */
function commandStart(tokens: string[]): number {
	let index = 0;
	while (index < tokens.length) {
		const token = tokens[index] as string;
		if (SHELL_COMMAND_PREFIXES.has(token) || /^[\w]+=/.test(token)) {
			index++;
			continue;
		}
		if (basename(token) === "env") {
			index++;
			while (tokens[index]?.startsWith("-") || /^[\w]+=/.test(tokens[index] ?? "")) {
				index += ["-u", "--unset", "-C", "--chdir"].includes(tokens[index] as string) ? 2 : 1;
			}
			continue;
		}
		if (token === "command") {
			index++;
			if (["-v", "-V"].includes(tokens[index] ?? "")) return tokens.length;
			while (["-p", "--"].includes(tokens[index] ?? "")) index++;
			continue;
		}
		break;
	}
	return index;
}

/** 候选已包含命令链、shell -c 载荷和命令替换；这里只解析程序与紧随的子命令。 */
export function forbiddenGitCommand(command: string): string | undefined {
	for (const candidate of collectBashCandidates(command, joinShellLines).flatMap(splitShellSegments)) {
		const tokens =
			candidate
				.match(/(?:[^\s"'\\()]|\\.|"[^"]*"|'[^']*')+|[()]/g)
				?.map((token) => token.replace(/\\(.)/g, "$1").replace(/["']/g, "")) ?? [];
		let index = commandStart(tokens);
		if (basename(tokens[index] ?? "") !== "git") continue;
		index++;
		while (tokens[index]?.startsWith("-")) {
			// Git global options with a separate value must not hide the actual subcommand.
			index += /^(?:-[Cc]|--(?:git-dir|work-tree|namespace|super-prefix|config-env|attr-source))$/.test(
				tokens[index] as string,
			)
				? 2
				: 1;
		}
		if (tokens[index] === "push") return candidate;
	}
	return undefined;
}

/** 工具调用边界；SDK 自身持久化不经过这里。bash 的目录保护刻意只做文本匹配。 */
export function subagentBoundaryViolation(
	policy: SubagentPolicy,
	tool: string,
	text: string | null,
	cwd: string,
): string | undefined {
	const deny = policy.deny.find((pattern) => patternMatchesToolCall(pattern, tool, text));
	if (deny) return `deny: ${deny}`;
	if (tool === "bash" && text) {
		const git = forbiddenGitCommand(text);
		if (git) return `git: ${git}`;
		if (text.includes(policy.agentDir) || PROTECTED_STATE_FILENAMES.some((name) => text.includes(name)))
			return "Percho state is read-only (bash text match)";
	}
	if ((tool === "edit" || tool === "write") && text) {
		// SDK 工具支持 @、~、file URL 与 Unicode 空格；在同样的字面路径上判定，避免前缀被包装绕过。
		let normalized = text.replace(/^@/, "").replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " ");
		if (normalized === "~") normalized = homedir();
		else if (normalized.startsWith("~/") || (process.platform === "win32" && normalized.startsWith("~\\")))
			normalized = join(homedir(), normalized.slice(2));
		if (normalized.startsWith("file://")) normalized = fileURLToPath(normalized);
		const path = resolve(cwd, normalized);
		const root = resolve(policy.agentDir);
		if (path === root || path.startsWith(root + sep)) return "Percho state is read-only";
	}
	return undefined;
}

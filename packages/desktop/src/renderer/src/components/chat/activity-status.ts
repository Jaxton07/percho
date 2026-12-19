import { type ScheduleToolAction, type ScheduleToolStatus, scheduleToolAction } from "@percho/shared";
import type { Translate } from "../../i18n";
import { scheduleToolLabel } from "./schedule-tool-label";
import { displayName } from "./tool-label";

export type ActivityStatus =
	| { kind: ActivityStatusKind }
	| { kind: "legacy"; name: string }
	| { kind: "schedule"; action?: ScheduleToolAction; finished: boolean; result?: ScheduleToolStatus };

const kinds = [
	"inspect",
	"edit",
	"command",
	"findFiles",
	"searchCode",
	"browseDirectory",
	"readFile",
	"countFile",
	"diskUsage",
	"processes",
	"openFiles",
	"request",
	"locateProgram",
	"mkdir",
	"copy",
	"move",
	"permissions",
	"gitHistory",
	"gitShow",
	"gitBranch",
	"gitFetch",
	"gitPush",
	"gitRebase",
	"prView",
	"prChecks",
	"ciWatch",
	"containers",
	"commandWaiting",
	"web",
	"subagent",
	"subagentSend",
	"subagentWait",
	"subagentStatus",
	"subagentCancel",
	"todo",
	"askUser",
	"toolSearch",
	"packageSearch",
	"chart",
	"chartReady",
	"chartError",
	"channelRead",
	"channelPost",
	"channelManage",
	"channelSubscribe",
	"channelUnsubscribe",
	"channelList",
	"scheduleDraft",
	"scheduleEnd",
	"scheduleReportFailure",
	"scheduleReportSuccess",
	"thinking",
	"working",
	"test",
	"quality",
	"build",
	"install",
	"changes",
	"commit",
	"dev",
] as const;
type ActivityStatusKind = (typeof kinds)[number];
export const STATUS = Object.fromEntries(kinds.map((kind) => [kind, { kind }])) as {
	[K in ActivityStatusKind]: { kind: K };
};

const tools: Record<string, ActivityStatusKind> = {
	read: "inspect",
	ls: "inspect",
	glob: "inspect",
	find: "inspect",
	grep: "inspect",
	edit: "edit",
	write: "edit",
	codemode: "command",
	webfetch: "web",
	web_search: "web",
	subagent: "subagent",
	subagent_send: "subagentSend",
	subagent_wait: "subagentWait",
	subagent_status: "subagentStatus",
	subagent_cancel: "subagentCancel",
	todo: "todo",
	ask_user: "askUser",
	tool_search: "toolSearch",
	search_pi_packages: "packageSearch",
	show_chart: "chart",
	channel_read: "channelRead",
	channel_post: "channelPost",
	channel_manage: "channelManage",
	channel_subscribe: "channelSubscribe",
	channel_unsubscribe: "channelUnsubscribe",
	channel_list: "channelList",
};

const scheduleTools: Record<string, ActivityStatusKind> = {
	propose_schedule: "scheduleDraft",
	end_schedule: "scheduleEnd",
	report_schedule_failure: "scheduleReportFailure",
	report_schedule_success: "scheduleReportSuccess",
};

const actions = new Map<string, ActivityStatusKind>([
	["rg", "searchCode"],
	["grep", "searchCode"],
	["ag", "searchCode"],
	["fd", "findFiles"],
	["find", "findFiles"],
	["ls", "browseDirectory"],
	["tree", "browseDirectory"],
	["cat", "readFile"],
	["head", "readFile"],
	["tail", "readFile"],
	["wc", "countFile"],
	["du", "diskUsage"],
	["df", "diskUsage"],
	["ps", "processes"],
	["pgrep", "processes"],
	["lsof", "openFiles"],
	["curl", "request"],
	["wget", "request"],
	["which", "locateProgram"],
	["whereis", "locateProgram"],
	["mkdir", "mkdir"],
	["cp", "copy"],
	["mv", "move"],
	["chmod", "permissions"],
	["git status", "changes"],
	["git diff", "changes"],
	["git commit", "commit"],
	["git log", "gitHistory"],
	["git show", "gitShow"],
	["git branch", "gitBranch"],
	["git fetch", "gitFetch"],
	["git push", "gitPush"],
	["git rebase", "gitRebase"],
	["gh pr view", "prView"],
	["gh pr checks", "prChecks"],
	["gh run watch", "ciWatch"],
	["docker ps", "containers"],
	["cargo test", "test"],
	["cargo check", "quality"],
]);

// Only remove literal wrappers. Keep quoted operators as data until the structure is known.
function commandWords(command: string): string[] {
	if (/[\r\n]/.test(command)) return [];
	const literal =
		/(?:2>\/dev\/null|&&|\||[\w./@:=+,-]+|(?:[a-zA-Z_]\w*=)?(?:"[^"$\x60\\]*"|'[^']*'))(?=[ \t]|$)/y;
	const input = command.trim();
	const words: string[] = [];
	for (let i = 0; i < input.length; ) {
		literal.lastIndex = i;
		const token = literal.exec(input);
		if (!token) return [];
		words.push(token[0]);
		i = literal.lastIndex;
		while (input[i] === " " || input[i] === "\t") i++;
	}
	if (words[0] === "cd" && words[2] === "&&") words.splice(0, 3);
	const start = words.findIndex((word) => !/^[_a-zA-Z]\w*=/.test(word));
	if (start < 0) return [];
	const pipe = words.indexOf("|");
	if (pipe >= 0) {
		if (!/^(head|tail)( -\d+| -n \d+)?$/.test(words.slice(pipe + 1).join(" "))) return [];
		words.length = pipe;
	}
	if (words.at(-1) === "2>/dev/null") words.pop();
	if (words.some((word) => word === "&&" || word === "2>/dev/null")) return [];
	return words.slice(start).map((word) => (/^["']/.test(word) ? word.slice(1, -1) : word));
}

function classifyCommand(args?: string): ActivityStatus {
	if (!args?.trimEnd().endsWith("}")) return STATUS.command;
	let command: unknown;
	try {
		command = JSON.parse(args)?.command;
	} catch {
		return STATUS.command;
	}
	if (typeof command !== "string") return STATUS.command;
	const words = commandWords(command);
	let [program, ...rest] = words;
	if (program === "npx" || program === "bunx") {
		if (rest[0] === "--yes" || rest[0] === "-y") rest.shift();
		[program, ...rest] = rest;
		// Only recognize known package binaries. A package named git or curl isn't the system program.
		if (
			!program ||
			!["vitest", "jest", "mocha", "playwright", "vite", "biome", "eslint", "prettier", "tsc"].includes(
				program,
			)
		)
			return STATUS.command;
	}
	if (!program) return STATUS.command;
	if (program === "git") {
		const [subcommand, ...params] = rest;
		for (let i = 0; i < params.length; i++) {
			const arg = params[i];
			if (arg === "--") break;
			if (subcommand === "commit" && (arg === "-m" || arg === "--message")) {
				i++;
				continue;
			}
			if (
				arg === "--help" ||
				arg === "--version" ||
				arg === "--dry-run" ||
				(subcommand === "push" && arg === "-n")
			)
				return STATUS.command;
			if (subcommand === "show" && arg?.includes(":") && !arg.startsWith("-")) return STATUS.readFile;
		}
	} else {
		for (const word of rest) {
			if (word === "--") break;
			if (word === "--help" || word === "--version") return STATUS.command;
		}
	}
	if (program === "rg") {
		for (let i = 0; i < rest.length; i++) {
			const arg = rest[i];
			if (arg === "--files") return STATUS.findFiles;
			if (arg === "-g" || arg === "--glob" || arg === "-t" || arg === "--type") {
				i++;
				continue;
			}
			if (
				!arg ||
				![
					"--hidden",
					"--no-ignore",
					"--no-ignore-vcs",
					"--no-ignore-parent",
					"--no-ignore-global",
					"--follow",
					"-L",
					"-u",
					"-uu",
					"-uuu",
				].includes(arg)
			)
				break;
		}
	}
	if (program === "find" && rest.some((word) => /^-(delete|exec|execdir|ok|okdir|fprint|fprintf)/.test(word)))
		return STATUS.command;
	if (program === "fd" && rest.some((word) => /^(-[xX]|--exec)/.test(word))) return STATUS.command;
	if (
		program === "sed" &&
		rest[0] === "-n" &&
		/^\d+(?:,\d+)?p$/.test(rest[1] ?? "") &&
		rest.slice(2).every((word) => !word.startsWith("-"))
	)
		return STATUS.readFile;

	for (const length of [3, 2, 1]) {
		if (rest.length + 1 < length) continue;
		const prefix = [program, ...rest.slice(0, length - 1)];
		if (prefix.some((word) => /\s/.test(word))) continue;
		const action = actions.get(prefix.join(" "));
		if (action) return STATUS[action];
	}
	if (["npm", "pnpm", "yarn", "bun"].includes(program)) {
		let action = rest[0] ?? "";
		const script = action === "run" || action === "run-script";
		if (script) action = rest[1] ?? "";
		if (action === "test" || action === "t") return STATUS.test;
		if (["lint", "typecheck", "type-check", "format", "check"].includes(action)) return STATUS.quality;
		if (action === "build") return STATUS.build;
		if (!script && ["install", "ci", "add"].includes(action)) return STATUS.install;
		if (action === "dev" || action === "start") return STATUS.dev;
		return STATUS.command;
	}
	if (
		["vitest", "jest", "mocha", "pytest"].includes(program) ||
		(program === "playwright" && rest[0] === "test")
	)
		return STATUS.test;
	if (program === "vite")
		return rest[0] === "build"
			? STATUS.build
			: !rest[0] || rest[0] === "dev" || rest[0] === "serve"
				? STATUS.dev
				: STATUS.command;
	if (program === "biome" || program === "ruff")
		return ["check", "lint", "format"].includes(rest[0] ?? "") ? STATUS.quality : STATUS.command;
	if (program === "tsc" && (rest.includes("--build") || rest.includes("-b"))) return STATUS.build;
	if (["eslint", "prettier", "tsc"].includes(program)) return STATUS.quality;
	return STATUS.command;
}

export function contributesActivity(name: string) {
	return name !== "show_image" && name !== "parallel";
}

export function activityStatus(
	name: string,
	args?: string,
	finished = false,
	scheduleResult?: ScheduleToolStatus,
): ActivityStatus | null {
	if (!contributesActivity(name)) return null;
	if (name === "bash") return classifyCommand(args);
	if (name === "schedule")
		return { kind: "schedule", action: scheduleToolAction(args), finished, result: scheduleResult };
	// Use the neutral tool name after the call; it describes the action without claiming an outcome.
	const scheduleKind = Object.hasOwn(scheduleTools, name) ? scheduleTools[name] : undefined;
	if (scheduleKind) return finished ? { kind: "legacy", name } : STATUS[scheduleKind];
	const kind = Object.hasOwn(tools, name) ? tools[name] : undefined;
	return kind ? STATUS[kind] : { kind: "legacy", name };
}

export function translateActivityStatus(status: ActivityStatus, t: Translate): string {
	if (status.kind === "legacy") return displayName(status.name, t);
	if (status.kind === "schedule") return scheduleToolLabel(t, status.action, !status.finished, status.result);
	if (status.kind === "working") return t("message.working");
	return t(`message.activity.${status.kind}`);
}

// @vitest-environment happy-dom
import {
	type AgentSessionEvent,
	buildChatRows,
	emptyTranscript,
	reduceEvent,
	type StreamingState,
} from "@percho/shared";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { en } from "../../i18n/en";
import { zh } from "../../i18n/zh";
import { MetaGroup } from "./MetaGroup";

vi.mock("thinking-orbs", () => ({ ThinkingOrb: () => <span data-orb="" /> }));

const locale = vi.hoisted(() => ({ language: "zh" as "zh" | "en" }));
vi.mock("../../i18n", async () => {
	const { en } = await import("../../i18n/en");
	const { zh } = await import("../../i18n/zh");
	return {
		useI18nStore: (select: (state: typeof locale) => unknown) => select(locale),
		useT: () => (key: string) =>
			key
				.split(".")
				.reduce<unknown>(
					(node, part) => (node as Record<string, unknown>)?.[part],
					locale.language === "zh" ? zh : en,
				) ?? key,
	};
});

function required<T>(value: T | null | undefined): T {
	if (value == null) throw new Error("Missing expected element or root");
	return value;
}

beforeEach(() => {
	vi.spyOn(window, "matchMedia").mockReturnValue({
		matches: true,
		addEventListener() {},
		removeEventListener() {},
	} as unknown as MediaQueryList);
});

let root: ReturnType<typeof createRoot> | undefined;
let container: HTMLDivElement | undefined;
afterEach(async () => {
	await act(() => root?.unmount());
	container?.remove();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

it.each([
	["read", "", "正在查看相关内容", "Reviewing relevant content"],
	["ls", "", "正在查看相关内容", "Reviewing relevant content"],
	["glob", "", "正在查看相关内容", "Reviewing relevant content"],
	["find", "", "正在查看相关内容", "Reviewing relevant content"],
	["grep", "", "正在查看相关内容", "Reviewing relevant content"],
	["edit", "", "正在编辑相关文件", "Editing relevant files"],
	["write", "", "正在编辑相关文件", "Editing relevant files"],
	["codemode", "", "正在执行命令", "Running a command"],
	["webfetch", "", "正在联网查询", "Searching online"],
	["web_search", "", "正在联网查询", "Searching online"],
	["subagent", "", "正在派发子代理任务", "Dispatching subagent tasks"],
	["subagent_send", "", "正在向子代理发送消息", "Messaging subagent"],
	["subagent_wait", "", "正在等待子代理", "Waiting for subagents"],
	["subagent_status", "", "正在查看子代理状态", "Inspecting subagents"],
	["subagent_cancel", "", "正在中断子代理", "Interrupting subagent"],
	["todo", "", "正在编辑 TODO 内容", "Editing TODO content"],
	["tool_search", "", "正在查找可用工具", "Finding available tools"],
	["show_chart", "", "正在准备图表…", "Preparing chart…"],
	["search_pi_packages", "", "正在查找相关扩展", "Finding relevant extensions"],
	["channel_read", "", "读取频道消息", "Reading channel messages"],
	["channel_post", "", "发送频道消息", "Sending channel messages"],
	["channel_manage", "", "管理频道", "Managing channels"],
	["channel_subscribe", "", "订阅频道", "Subscribing to a channel"],
	["channel_unsubscribe", "", "退订频道", "Unsubscribing from a channel"],
	["channel_list", "", "查看频道列表", "Listing channels"],
	["propose_schedule", "", "正在拟定定时任务草案", "Drafting a scheduled task"],
	["end_schedule", "{}", "正在查看或停止定时任务", "Looking up or stopping a scheduled task"],
	["report_schedule_failure", "", "正在报告本次定时运行失败", "Reporting a scheduled run failure"],
	["report_schedule_success", "", "正在报告本次检查完成", "Reporting a completed check"],
	["mcp__server__tool", "", "server › tool", "server › tool"],
	[
		"bash",
		JSON.stringify({ command: "cd packages/desktop && npm run build" }),
		"正在构建项目",
		"Building the project",
	],
	[
		"bash",
		JSON.stringify({ command: "PI_CODING_AGENT_DIR=isolated npm run test" }),
		"正在运行项目测试",
		"Running project tests",
	],
	[
		"bash",
		JSON.stringify({ command: "git diff --stat 2>/dev/null" }),
		"正在查看项目改动",
		"Reviewing project changes",
	],
	[
		"bash",
		JSON.stringify({ command: 'rg -n "SessionManager" packages | head -50' }),
		"正在搜索代码",
		"Searching code",
	],
	[
		"bash",
		JSON.stringify({ command: 'git commit -m "fix && test"' }),
		"正在记录本次修改",
		"Committing changes",
	],
	[
		"bash",
		JSON.stringify({ command: 'git commit -m "--dry-run"' }),
		"正在记录本次修改",
		"Committing changes",
	],
	["bash", JSON.stringify({ command: "rg --no-ignore-vcs --files" }), "正在查找文件", "Finding files"],
	["bash", JSON.stringify({ command: "rg -- '--help'" }), "正在搜索代码", "Searching code"],
	["bash", JSON.stringify({ command: "npx git push" }), "正在执行命令", "Running a command"],
	["bash", JSON.stringify({ command: "bunx curl example.com" }), "正在执行命令", "Running a command"],
	["bash", JSON.stringify({ command: "bunx -y eslint src" }), "正在检查代码质量", "Checking code quality"],
	["bash", JSON.stringify({ command: "rg -g '*.ts' --files" }), "正在查找文件", "Finding files"],
	[
		"bash",
		JSON.stringify({ command: "git show HEAD:README.md" }),
		"正在查看文件内容",
		"Reading file contents",
	],
	["bash", JSON.stringify({ command: 'FOO="a b" npm test' }), "正在运行项目测试", "Running project tests"],
	["bash", JSON.stringify({ command: "rg --hidden --files" }), "正在查找文件", "Finding files"],
	[
		"bash",
		JSON.stringify({ command: "git diff | tail -n 10" }),
		"正在查看项目改动",
		"Reviewing project changes",
	],
	["bash", JSON.stringify({ command: "rg -e --files" }), "正在搜索代码", "Searching code"],
	["bash", JSON.stringify({ command: "git push --dry-run" }), "正在执行命令", "Running a command"],
	["bash", JSON.stringify({ command: 'rg "a | head" src' }), "正在搜索代码", "Searching code"],
	["bash", JSON.stringify({ command: "npm test && npm run build" }), "正在执行命令", "Running a command"],
	["bash", JSON.stringify({ command: 'rg "$dynamic"' }), "正在执行命令", "Running a command"],
	["bash", JSON.stringify({ command: "rg a | grep b" }), "正在执行命令", "Running a command"],
	["bash", JSON.stringify({ command: "rg a | head file" }), "正在执行命令", "Running a command"],
	["bash", JSON.stringify({ command: 'git "log --" tests' }), "正在执行命令", "Running a command"],
	["bash", JSON.stringify({ command: 'gh "pr view"' }), "正在执行命令", "Running a command"],
	["bash", JSON.stringify({ command: "npm test\nnpm run build" }), "正在执行命令", "Running a command"],
	["bash", JSON.stringify({ command: 'git diff | head "' }), "正在执行命令", "Running a command"],
	["bash", JSON.stringify({ command: "cargo check" }), "正在检查代码质量", "Checking code quality"],
	["bash", JSON.stringify({ command: "cargo test" }), "正在运行项目测试", "Running project tests"],
	["bash", JSON.stringify({ command: "git pushy" }), "正在执行命令", "Running a command"],
	["bash", JSON.stringify({ command: "git log -- tests/" }), "正在查看提交历史", "Reviewing commit history"],
	["bash", JSON.stringify({ command: "git show HEAD" }), "正在查看提交详情", "Reviewing commit details"],
	["bash", JSON.stringify({ command: "git branch" }), "正在处理 Git 分支", "Working with Git branches"],
	["bash", JSON.stringify({ command: "git fetch" }), "正在获取远程更新", "Fetching remote updates"],
	["bash", JSON.stringify({ command: "git push" }), "正在推送代码", "Pushing changes"],
	["bash", JSON.stringify({ command: "git rebase main" }), "正在整理提交历史", "Rebasing commits"],
	["bash", JSON.stringify({ command: "gh pr view" }), "正在查看 PR 详情", "Reviewing a pull request"],
	["bash", JSON.stringify({ command: "gh pr checks" }), "正在检查 CI 状态", "Checking CI status"],
	["bash", JSON.stringify({ command: "gh run watch" }), "正在等待 CI 完成", "Waiting for CI to finish"],
	["bash", JSON.stringify({ command: "docker ps" }), "正在查看容器列表", "Listing containers"],
	["bash", JSON.stringify({ command: "sed -i 's/a/b/' file" }), "正在执行命令", "Running a command"],
	["bash", JSON.stringify({ command: "find . -delete" }), "正在执行命令", "Running a command"],
	["bash", JSON.stringify({ command: 'echo "npm test"' }), "正在执行命令", "Running a command"],
	["bash", JSON.stringify({ command: "rg --files-with-matches pattern" }), "正在搜索代码", "Searching code"],
	["bash", JSON.stringify({ command: "find . -name readme" }), "正在查找文件", "Finding files"],
	["bash", JSON.stringify({ command: "ls -la" }), "正在浏览目录结构", "Browsing directories"],
	[
		"bash",
		JSON.stringify({ command: "sed -n '100,200p' file" }),
		"正在查看文件内容",
		"Reading file contents",
	],
	["bash", JSON.stringify({ command: "wc -l file" }), "正在统计文件内容", "Counting file contents"],
	["bash", JSON.stringify({ command: "du -sh ." }), "正在检查磁盘占用", "Checking disk usage"],
	["bash", JSON.stringify({ command: "ps aux" }), "正在检查运行中的进程", "Checking running processes"],
	["bash", JSON.stringify({ command: "lsof -i" }), "正在检查资源占用", "Checking open files"],
	[
		"bash",
		JSON.stringify({ command: "curl https://example.com" }),
		"正在请求网络资源",
		"Requesting network resources",
	],
	["bash", JSON.stringify({ command: "which git" }), "正在查找可执行程序", "Locating programs"],
	["bash", JSON.stringify({ command: "mkdir dir" }), "正在创建目录", "Creating directories"],
	["bash", JSON.stringify({ command: "cp a b" }), "正在复制文件", "Copying files"],
	["bash", JSON.stringify({ command: "mv a b" }), "正在移动文件", "Moving files"],
	["bash", JSON.stringify({ command: "chmod +x file" }), "正在修改文件权限", "Changing file permissions"],
	["bash", JSON.stringify({ command: "rg --files" }), "正在查找文件", "Finding files"],
	["bash", '{"command":"npm test"}', "正在运行项目测试", "Running project tests"],
	["bash", '{"command":"pnpm run typecheck"}', "正在检查代码质量", "Checking code quality"],
	["bash", '{"command":"yarn build"}', "正在构建项目", "Building the project"],
	["bash", '{"command":"npm ci"}', "正在安装项目依赖", "Installing project dependencies"],
	["bash", '{"command":"git diff"}', "正在查看项目改动", "Reviewing project changes"],
	["bash", '{"command":"git commit"}', "正在记录本次修改", "Committing changes"],
	[
		"bash",
		JSON.stringify({ command: 'git commit -m "fix status flow"' }),
		"正在记录本次修改",
		"Committing changes",
	],
	["bash", JSON.stringify({ command: "npx vitest run" }), "正在运行项目测试", "Running project tests"],
	["bash", JSON.stringify({ command: "vite build" }), "正在构建项目", "Building the project"],
	["bash", JSON.stringify({ command: "biome init" }), "正在执行命令", "Running a command"],
	["bash", JSON.stringify({ command: 'git" status"' }), "正在执行命令", "Running a command"],
	["bash", '{"command":"npm run dev"}', "正在启动开发服务", "Starting the development server"],
	["bash", '{"command":"git log -- test"}', "正在查看提交历史", "Reviewing commit history"],
	["bash", '{"command":"npm run mystery-build"}', "正在执行命令", "Running a command"],
	["bash", '{"command":"npm test && npm build"}', "正在执行命令", "Running a command"],
	["bash", '{"command":"npm test"', "正在执行命令", "Running a command"],
] as const)("真实投影的 %s %s 双语摘要", async (name, args, chinese, english) => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
	const streaming: StreamingState = {
		id: "stream",
		text: "",
		thinking: "",
		pendingImages: [],
		subagentRuns: [],
		subagentByToolCallId: {},
		activeToolIndex: 0,
		toolByContentIndex: {},
		rawToolOutputs: {},
		textBlockIndex: null,
		tools: [{ key: "1", id: "1", name, args, output: "content", state: "running" }],
		activity: [{ id: "c0", kind: "tool", name, args }],
	};
	const row = buildChatRows(
		{ messages: [], streaming, agentActive: true, compacting: false },
		"session",
	).find((r) => r.kind === "metaGroup");
	if (row?.kind !== "metaGroup") throw new Error("Missing projected group");
	for (const [language, expected] of [
		["zh", chinese],
		["en", english],
	] as const) {
		locale.language = language;
		await act(() =>
			required(root).render(<MetaGroup viewKey={language} items={row.items} working={row.working} />),
		);
		expect(required(container.querySelector("summary")).textContent).toBe(expected);
	}
});

it.each([
	["list", "read", "正在查询定时任务", "查询定时任务"],
	["get", "read", "正在查看定时任务详情", "查看定时任务详情"],
	["create", "pending_confirmation", "正在拟定定时任务草案", "拟定定时任务草案 · 待确认"],
	["update", "pending_confirmation", "正在拟定任务修改", "修改定时任务 · 待确认"],
	["pause", "pending_confirmation", "正在拟定任务暂停", "暂停定时任务 · 待确认"],
	["resume", "error", "正在拟定任务恢复", "恢复定时任务 · 失败"],
	["end", "applied", "正在处理任务结束", "结束定时任务 · 已生效"],
] as const)(
	"schedule %s uses its action and actual result in the status and tool card",
	async (action, status, running, finished) => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		locale.language = "zh";
		container = document.createElement("div");
		document.body.append(container);
		root = createRoot(container);
		let state = emptyTranscript();
		const send = (type: string, fields: object = {}) => {
			state = reduceEvent(state, { type, ...fields } as AgentSessionEvent);
		};
		const args = { action };
		const toolCall = { type: "toolCall", id: "schedule-1", name: "schedule", arguments: args };
		send("agent_start");
		send("message_update", {
			assistantMessageEvent: { type: "toolcall_start", contentIndex: 0, partial: { content: [toolCall] } },
		});
		send("message_update", { assistantMessageEvent: { type: "toolcall_end", contentIndex: 0, toolCall } });
		send("tool_execution_start", { toolCallId: toolCall.id, toolName: toolCall.name, args });
		const render = async () => {
			const row = buildChatRows(state, "session").find((r) => r.kind === "metaGroup");
			if (row?.kind !== "metaGroup") throw new Error("Missing projected group");
			await act(() =>
				required(root).render(<MetaGroup items={row.items} working={row.working} endImmediately />),
			);
			return required(required(container).querySelector("summary")).textContent;
		};
		expect(await render()).toBe(running);
		send("tool_execution_end", {
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			isError: false,
			result: { details: { status }, content: [] },
		});
		expect(await render()).toBe(finished);
		send("agent_end", { messages: [] });
		expect(await render()).toContain(finished);
	},
);

it.each([
	[
		"zh",
		"propose_schedule",
		{ prompt: "Daily brief" },
		"正在拟定定时任务草案",
		"拟定定时任务草案",
		"组合执行",
		undefined,
	],
	[
		"en",
		"propose_schedule",
		{ prompt: "Daily brief" },
		"Drafting a scheduled task",
		"Draft a scheduled task",
		"Run script",
		undefined,
	],
	[
		"zh",
		"schedule",
		{ action: "pause" },
		"正在拟定任务暂停",
		"暂停定时任务 · 待确认",
		"组合执行",
		"pending_confirmation",
	],
	[
		"en",
		"schedule",
		{ action: "end" },
		"Handling the end of a scheduled task",
		"End scheduled task · Applied",
		"Run script",
		"applied",
	],
] as const)("%s：%s 在组合执行中的文案", async (language, tool, args, running, name, script, status) => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	locale.language = language;
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
	let state = emptyTranscript();
	const send = (type: string, fields: object = {}) => {
		state = reduceEvent(state, { type, ...fields } as AgentSessionEvent);
	};
	const content: object[] = [];
	const startTool = (id: string, toolName: string, index: number, args: object) => {
		const toolCall = { type: "toolCall", id, name: toolName, arguments: args };
		content.push(toolCall);
		send("message_update", {
			assistantMessageEvent: { type: "toolcall_start", contentIndex: index, partial: { content } },
		});
		send("message_update", {
			assistantMessageEvent: { type: "toolcall_end", contentIndex: index, toolCall },
		});
		send("tool_execution_start", { toolCallId: id, toolName, args });
	};
	const endTool = (toolCallId: string, toolName: string) => {
		send("tool_execution_end", {
			toolCallId,
			toolName,
			isError: false,
			result: { content: [], ...(toolName === tool && { details: { status } }) },
		});
	};
	const summary = async () => {
		const row = buildChatRows(state, "session").find((r) => r.kind === "metaGroup");
		if (row?.kind !== "metaGroup") throw new Error("Missing projected group");
		await act(() =>
			required(root).render(<MetaGroup items={row.items} working={row.working} endImmediately />),
		);
		return required(container?.querySelector("summary")).textContent;
	};
	send("agent_start");
	startTool("root", "codemode", 0, {});
	send("tool_execution_start", {
		toolCallId: "root/1",
		parentToolCallId: "root",
		toolName: tool,
		args,
	});
	expect(await summary()).toBe(running);
	endTool("root/1", tool);
	if (status) expect(await summary()).toBe(name);
	endTool("root", "codemode");
	startTool("direct", tool, 1, args);
	expect(await summary()).toBe(running);
	endTool("direct", tool);
	expect(await summary()).toBe(name);
	send("agent_end", { messages: [] });
	expect(await summary()).toBe(`${script} ×1 · ${name} ×1`);
});

it("正文后的图片状态不能借用正文前工具摘要", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
	let state = reduceEvent(emptyTranscript(), { type: "agent_start" } as AgentSessionEvent);
	const tool = (name: string, id: string, index: number) => [
		{
			type: "message_update",
			assistantMessageEvent: {
				type: "toolcall_start",
				contentIndex: index,
				partial: { content: [{ type: "toolCall", name }] },
			},
		},
		{
			type: "message_update",
			assistantMessageEvent: {
				type: "toolcall_end",
				contentIndex: index,
				toolCall: { id, name, arguments: {} },
			},
		},
		{ type: "tool_execution_start", toolCallId: id, toolName: name, args: {} },
	];
	for (const event of [
		...tool("read", "before", 0),
		{
			type: "tool_execution_end",
			toolCallId: "before",
			toolName: "read",
			isError: false,
			result: { content: [] },
		},
		{
			type: "message_update",
			assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "body boundary" },
		},
		...tool("show_image", "after", 2),
	])
		state = reduceEvent(state, event as AgentSessionEvent);
	const rows = buildChatRows(state, "session");
	const row = rows.findLast((r) => r.kind === "metaGroup");
	if (row?.kind !== "metaGroup") throw Error("Missing post-body group");
	expect(row.items.flatMap((i) => i.tools).map((t) => t.name)).toEqual(["show_image"]);
	await act(() =>
		required(root).render(<MetaGroup items={row.items} working endImmediately={row.endImmediately} />),
	);
	expect(container.querySelector("summary")?.textContent).toBe("Working");
});

it.each([false, true])("真实子代理事件投影，前置已提交工具=%s：双语摘要及结束撤销", async (withHistory) => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
	const event = (type: string, extra: Record<string, unknown> = {}) =>
		({ type, ...extra }) as AgentSessionEvent;
	const baseline = emptyTranscript();
	if (withHistory)
		baseline.messages = [
			{
				kind: "assistant",
				id: "old-message",
				text: "",
				thinking: "",
				timestamp: 0,
				tools: [
					{ key: "old", id: "old", name: "read", args: "{}", output: "", state: "done", blockIndex: 9 },
				],
			},
		];
	let state = reduceEvent(baseline, event("agent_start"));
	if (withHistory) {
		state = reduceEvent(state, event("message_start", { message: { role: "assistant", content: [] } }));
		state = reduceEvent(
			state,
			event("message_update", {
				assistantMessageEvent: {
					type: "toolcall_start",
					contentIndex: 0,
					partial: { content: [{ type: "toolCall", name: "subagent" }] },
				},
			}),
		);
		state = reduceEvent(
			state,
			event("message_update", {
				assistantMessageEvent: {
					type: "toolcall_end",
					contentIndex: 0,
					toolCall: {
						id: "child",
						name: "subagent",
						arguments: { tasks: [{ task: "one" }, { task: "two" }] },
					},
				},
			}),
		);
	}
	state = reduceEvent(
		state,
		event("tool_execution_start", {
			toolCallId: "child",
			toolName: "subagent",
			args: { tasks: [{ task: "one" }, { task: "two" }] },
		}),
	);
	state = reduceEvent(
		state,
		event("tool_execution_update", {
			toolCallId: "child",
			toolName: "subagent",
			partialResult: {
				details: {
					results: [
						{ agent: "worker", task: "one", status: "running", exitCode: -1 },
						{ agent: "worker", task: "two", status: "queued", exitCode: -1 },
					],
				},
			},
		}),
	);
	const draw = async () => {
		const rows = buildChatRows(state, "session");
		const row = rows.find((r) => r.kind === "metaGroup");
		if (row?.kind !== "metaGroup") throw new Error("Missing projected group");
		await act(() =>
			required(root).render(
				<MetaGroup
					viewKey={`${row.key}:${locale.language}`}
					items={row.items}
					working={row.working}
					subagentCount={row.subagentCount}
					activeSubagent={row.activeSubagent}
				/>,
			),
		);
		return { rows, row };
	};
	const { rows, row } = await draw();
	expect(rows.some((r) => r.kind === "streamingSubagents")).toBe(true);
	expect(row.items.flatMap((item) => item.tools).some((tool) => tool.name === "subagent")).toBe(false);
	expect(
		row.items
			.flatMap((item) => item.activity ?? [])
			.some((entry) => entry.kind === "tool" && entry.name === "subagent"),
	).toBe(false);
	for (const [language, expected] of [
		["zh", "正在派发子代理任务"],
		["en", "Dispatching subagent tasks"],
	] as const) {
		locale.language = language;
		await draw();
		expect(container.querySelector("summary")?.textContent).toBe(expected);
	}
	state = reduceEvent(
		state,
		event("tool_execution_end", {
			toolCallId: "child",
			toolName: "subagent",
			isError: false,
			result: {
				details: {
					results: [
						{ agent: "worker", task: "one", status: "done", exitCode: 0 },
						{ agent: "worker", task: "two", status: "done", exitCode: 0 },
					],
				},
			},
		}),
	);
	const ended = await draw();
	expect(ended.row.activeSubagent).toBeUndefined();
	expect(container.querySelector("summary")?.textContent).not.toBe("Dispatching subagent tasks");
});

it("图片和组合包装不覆盖有效摘要，展开保留原始工具详情", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	locale.language = "en";
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
	const tools = ["read", "show_image", "parallel"].map((name, i) => ({
		key: `${i}`,
		id: `${i}`,
		name,
		args: '{"path":"private-file"}',
		output: "original-output",
		state: "running" as const,
	}));
	const streaming: StreamingState = {
		id: "stream",
		text: "",
		thinking: "",
		pendingImages: [],
		subagentRuns: [],
		subagentByToolCallId: {},
		activeToolIndex: 2,
		toolByContentIndex: {},
		rawToolOutputs: {},
		textBlockIndex: null,
		tools,
		activity: tools.map((tool) => ({ id: tool.id, kind: "tool" as const, name: tool.name, args: tool.args })),
	};
	const row = buildChatRows(
		{ messages: [], streaming, agentActive: true, compacting: false },
		"session",
	).find((r) => r.kind === "metaGroup");
	if (row?.kind !== "metaGroup") throw new Error("Missing projected group");
	await act(() => required(root).render(<MetaGroup items={row.items} working />));
	const summary = required(container.querySelector("summary"));
	expect(summary.textContent).toBe("Reviewing relevant content");
	await act(() => summary.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })));
	const detail = required(container.querySelector("details details summary"));
	expect(detail.textContent).toContain("Read");
	await act(() => detail.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })));
	expect(container.textContent).toContain("private-file");
	expect(container.textContent).toContain("original-output");
});

it("减少动态时立即同步最新摘要，等待间隙不伪装思考", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.useFakeTimers();
	vi.setSystemTime(10_000);
	locale.language = "zh";
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
	const thinking = { id: "thinking", kind: "thinking" as const, text: "reason" };
	const first = { id: "first", kind: "tool" as const, name: "first_tool", args: "first arg" };
	const second = { id: "second", kind: "tool" as const, name: "second_tool", args: "second arg" };
	const render = async (activity: (typeof thinking | typeof first)[], working = true) => {
		if (!root) throw new Error("Missing root");
		await act(() =>
			root?.render(<MetaGroup items={[{ thinking: "", tools: [], activity }]} working={working} />),
		);
	};
	await render([]);
	expect(container.textContent).toContain(zh.message.working);
	await render([thinking]);
	expect(container.textContent).toContain(zh.message.activity.thinking);
	await render([thinking, first]);
	expect(container.textContent).not.toContain(zh.message.activity.thinking);
	expect(container.textContent).toContain("first_tool");
	expect(container.textContent).not.toContain("first arg");
	const summary = required(container.querySelector("summary"));
	const statusRow = required(summary.querySelector(".activity-status"));
	await render([thinking, first, second]);
	expect(container.textContent).toContain("second_tool");
	expect(container.textContent).not.toContain("second arg");
	expect(summary.querySelector(".activity-status")).toBe(statusRow);
	expect(summary.textContent).not.toContain("first_tool");
	await act(() => vi.advanceTimersByTime(1000));
	expect(container.textContent).toContain("second_tool");
	await render([], false);
	expect(container.textContent).not.toContain(zh.message.activity.thinking);
	await render([thinking]);
	expect(container.textContent).toContain(zh.message.activity.thinking);
	expect(summary.textContent).not.toContain("reason");
	expect(summary.querySelector(".activity-status")).toBe(statusRow);
});

it.each(["zh", "en"] as const)("%s 工具标题、状态行与完整详情展开交互", async (language) => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	locale.language = language;
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
	const tool = {
		key: "1",
		id: "1",
		name: "custom_tool",
		args: "argument-value",
		output: "output-value",
		state: "running" as const,
	};
	const items = [
		{
			thinking: "",
			tools: [tool],
			activity: [{ id: "a", kind: "tool" as const, name: tool.name, args: tool.args }],
		},
	];
	await act(() => required(root).render(<MetaGroup items={items} working />));
	const summary = required(container.querySelector("summary"));
	expect(summary.textContent).not.toContain((language === "zh" ? zh : en).message.working);
	expect(summary.textContent).toContain("custom_tool");
	expect(summary.textContent).not.toContain("argument-value");
	expect(summary.querySelector("[data-orb]")).not.toBeNull();
	expect(container.querySelector(".meta-dot-running")).not.toBeNull();
	const name = required(summary.querySelector(".activity-status-label"));
	const statusRow = required(summary.querySelector(".activity-status"));
	expect(name.classList.contains("font-bold")).toBe(true);
	expect(required(name.parentElement).textContent).not.toContain("argument-value");
	expect(statusRow.querySelector(".status-particles")).toBeNull();
	expect(statusRow.classList.contains("font-bold")).toBe(false);
	await act(() => summary.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })));
	expect(summary.closest("details")?.open).toBe(true);
	expect(summary.querySelector(".activity-status")).toBe(statusRow);
	expect(summary.textContent).toContain("custom_tool");
	const detail = required(container.querySelector("details details summary"));
	await act(() => detail.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })));
	expect(container.textContent).toContain("argument-value");
	expect(container.textContent).toContain("output-value");
	await act(() => summary.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })));
	expect(summary.closest("details")?.open).toBe(false);
	const thinking = [
		{ thinking: "", tools: [], activity: [{ id: "think", kind: "thinking" as const, text: "reason" }] },
	];
	await act(() => required(root).render(<MetaGroup items={thinking} working />));
	const label = required(summary.querySelector(".activity-status-label"));
	expect(label.classList.contains("font-bold")).toBe(name.classList.contains("font-bold"));
	await act(() => required(root).render(<MetaGroup items={items} working />));
	expect(summary.textContent).not.toContain((language === "zh" ? zh : en).message.working);
	const finished = [
		{
			thinking: "",
			tools: [
				{ ...tool, state: "done" as const },
				{ ...tool, key: "2", id: "2", state: "done" as const },
			],
		},
	];
	await act(() => required(root).render(<MetaGroup items={finished} working={false} endImmediately />));
	expect(summary.textContent).not.toContain((language === "zh" ? zh : en).message.activity.thinking);
	expect(summary.textContent).toContain("custom_tool");
	expect(summary.textContent).toContain("2");
	expect(container.querySelectorAll(".meta-dot-running")).toHaveLength(0);
	expect(summary.querySelector(".activity-status")).toBeNull();
});

it("保留短间隙缓冲，真实结束立即撤下状态行；完整思考仍按需展开", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.useFakeTimers();
	locale.language = "zh";
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
	const item = {
		thinking: "full thinking value",
		tools: [],
		activity: [{ id: "think", kind: "thinking" as const, text: "full thinking value" }],
	};
	const render = (working: boolean, endImmediately = false) =>
		act(() =>
			required(root).render(<MetaGroup working={working} endImmediately={endImmediately} items={[item]} />),
		);
	await render(true);
	const summary = required(container.querySelector("summary"));
	const statusRow = required(summary.querySelector(".activity-status"));
	expect(summary.textContent).not.toContain("full thinking value");
	await render(false);
	await act(() => vi.advanceTimersByTime(1499));
	expect(summary.querySelector(".activity-status")).toBe(statusRow);
	await render(true);
	await act(() => vi.advanceTimersByTime(10));
	expect(summary.querySelector(".activity-status")).toBe(statusRow);
	await act(() => summary.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })));
	const thinkingSummary = required(container.querySelector("details details summary"));
	await act(() =>
		thinkingSummary.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })),
	);
	expect(container.textContent).toContain("full thinking value");
	await render(false, true);
	expect(statusRow.isConnected).toBe(false);
});

it("follows actual Code Mode child calls from the SDK through the live chat projection", async () => {
	const { runActivityFixture } = await import("../../../../../../backend/test/activity-fixture");
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	locale.language = "en";
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
	let state = emptyTranscript();
	const labels: string[] = [];
	const capture = async () => {
		const row = buildChatRows(state, "fixture").findLast((r) => r.kind === "metaGroup");
		if (row?.kind !== "metaGroup") throw Error("No live group");
		await act(() => required(root).render(<MetaGroup items={row.items} working={row.working} />));
		labels.push(required(container?.querySelector("summary")).textContent ?? "");
	};
	await runActivityFixture((event) => {
		state = reduceEvent(state, event);
	}, capture);
	expect(labels).toEqual(["Reviewing relevant content", "Searching code", "Running project tests"]);
	await capture();
	expect(labels.at(-1)).toBe("Running a command");
}, 15000);

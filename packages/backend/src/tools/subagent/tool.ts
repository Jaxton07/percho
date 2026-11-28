import {
	type AgentToolResult,
	defineTool,
	type ExtensionContext,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { DEFAULT_AGENT, discoverAgents, findAgent } from "./agents";
import type { SubagentGroup } from "./group";
import type { SingleResult } from "./runner";
import { subagentToolNames } from "./tool-names";

const MAX_TASKS = 8;
const MAX_TITLE_LENGTH = 80;
const titleSchema = Type.String({
	minLength: 1,
	maxLength: MAX_TITLE_LENGTH,
	pattern: "^[^\\r\\n\\u2028\\u2029]*\\S[^\\r\\n\\u2028\\u2029]*$",
	description: `Short task title: nonblank single line, 1-${MAX_TITLE_LENGTH} Unicode characters; surrounding whitespace is trimmed.`,
});

const taskSchema = Type.Object({
	title: titleSchema,
	agent: Type.Optional(Type.String({ minLength: 1, description: "Custom agent name; defaults to worker" })),
	task: Type.String({ minLength: 1, description: "Self-contained task for the subagent" }),
});

/**
 * 拍平为单一 object schema（导出供测试断言）。不能用 Type.Union/Intersect：
 * - openai-completions 路径原样发送 schema，anyOf 顶层无 type:"object"，DeepSeek 直接 400；
 * - anthropic 路径的 convertTools 只保留顶层 properties/required，anyOf 会被剥成空 object，
 *   模型失去参数描述（kimi 断流/参数空洞的诱因）。
 * single / parallel 的互斥约束因此下沉到 execute 运行时校验。
 */
export const subagentParams = Type.Object({
	title: Type.Optional(titleSchema),
	agent: Type.Optional(
		Type.String({ minLength: 1, description: "Custom agent name; defaults to worker (single run)" }),
	),
	task: Type.Optional(
		Type.String({ minLength: 1, description: "Self-contained task for the subagent (single run)" }),
	),
	tasks: Type.Optional(
		Type.Array(taskSchema, {
			minItems: 1,
			maxItems: MAX_TASKS,
			description: `Parallel runs (up to ${MAX_TASKS} tasks), each with title and task; mutually exclusive with title/agent/task`,
		}),
	),
	confirmProjectAgents: Type.Optional(Type.Boolean()),
});

export interface MakeSubagentToolDeps {
	group: SubagentGroup;
}

interface SubagentDetails {
	mode: "single" | "parallel";
	results: SingleResult[];
}

function taskTitle(value: unknown): string {
	if (
		typeof value !== "string" ||
		!value.trim() ||
		Array.from(value).length > MAX_TITLE_LENGTH ||
		/[\r\n\u2028\u2029]/.test(value)
	)
		throw new Error(`title must be a nonblank single line of 1-${MAX_TITLE_LENGTH} Unicode characters`);
	return value.trim();
}

async function confirmProjectAgents(
	ctx: ExtensionContext,
	shouldConfirm: boolean,
	agents: Array<{ name: string; source: string }>,
): Promise<void> {
	const projectNames = [
		...new Set(agents.filter((agent) => agent.source === "project").map((agent) => agent.name)),
	];
	if (!shouldConfirm || projectNames.length === 0 || !ctx.hasUI) return;
	const allowed = await ctx.ui.confirm(
		"Allow project subagent definitions?",
		`This project provides subagent definitions: ${projectNames.join(", ")}. Their instructions will be executed in isolated sessions.`,
	);
	if (!allowed) throw new Error("Project subagent definitions were not approved");
}

/** 内置进程内 subagent 工具：single + bounded parallel，子会话深度固定为 1。 */
export function makeSubagentTool(deps: MakeSubagentToolDeps): ToolDefinition {
	// defineTool：官方 1.0.4 的类型收窄入口（execute 参数由 TParams 推导）
	return defineTool({
		name: "subagent",
		// 子会话会跑工具（可能改环境），权限由子会话扩展求值 → 这里如实声明为写且可破坏
		// （声明不参与本机弹窗判定：自研工具在权限门控里走「内置短路」，见 permissions/annotations.ts）
		annotations: { readOnlyHint: false, destructiveHint: true },
		label: "Subagent",
		description:
			"Delegate one self-contained task to an isolated subagent with its own context window. It can read\nand edit files, run commands and tests, and fetch docs. It cannot see this conversation, cannot\nspawn further subagents, cannot commit or push, and cannot change Percho's own configuration.\n\nUse it for work you can specify with a clear acceptance criterion: multi-file implementation or\nrefactor, fixing a failing suite, investigating an unfamiliar area. Do not delegate a single file\nread or a one-line answer — do that yourself.\n\nWrite the brief as if to a capable engineer who just joined: the goal, relevant paths, constraints,\nthe acceptance criteria, and what you already know. Anything you omit will be rediscovered at extra\ncost.\n\n{title, task, agent?} runs one task. Every item in tasks also requires its own title and task. {tasks:[...]} runs independent tasks in parallel (up to 8, 4 at a\ntime); creation returns immediately with parent-local short ids; at most four tasks execute across this entire parent session. Omit `agent` to use the built-in subagent.\n\nReturns acceptance, never a completion claim. Use subagent_status to read state and the final report or subagent_cancel to cancel. The user can open the actual transcript from the card. Directed continuation and explicit waiting are not yet supported.\n\nSpecify agent only for a custom definition. Bash is not path-restricted except for the git allowlist and text-level Percho state protection. Write scope is not enforced. Agent deny, the git allowlist, and read-only <agentDir> always apply, including fullAccess and permissions.json disabled; boundaries can only be tightened.",
		parameters: subagentParams,
		execute: async (
			toolCallId,
			rawParams,
			signal,
			_onUpdate,
			ctx,
		): Promise<AgentToolResult<SubagentDetails>> => {
			const params = rawParams as Static<typeof subagentParams>;
			// 原 Union 的互斥约束运行时兜底：tasks 非空 → parallel，否则 agent+task 必填
			const parallelTasks = params.tasks?.length ? params.tasks : undefined;
			if (
				parallelTasks &&
				(params.title !== undefined || params.task !== undefined || params.agent !== undefined)
			)
				throw new Error(
					"tasks is mutually exclusive with title, task and agent; give each item its own title and task",
				);
			let tasks: Array<Static<typeof taskSchema>>;
			if (parallelTasks) {
				tasks = parallelTasks;
			} else {
				if (params.title === undefined)
					throw new Error('Missing "title": provide a short title separately from task');
				if (!params.task) {
					throw new Error(
						'Missing "task": pass { title, task } for one run or { tasks: [{title, task}, ...] } for parallel',
					);
				}
				tasks = [{ title: params.title, agent: params.agent, task: params.task }];
			}
			tasks = tasks.map((task) => ({ ...task, title: taskTitle(task.title) }));
			const mode: SubagentDetails["mode"] = parallelTasks ? "parallel" : "single";
			const shouldConfirm = params.confirmProjectAgents !== false;
			const projectTrusted = ctx.isProjectTrusted();
			const agents = await discoverAgents(ctx.cwd, { projectTrusted });
			const definitions = tasks.map((task) => ({
				task,
				cwd: ctx.cwd,
				agent: findAgent(agents, task.agent ?? DEFAULT_AGENT),
			}));
			await confirmProjectAgents(
				ctx,
				shouldConfirm,
				definitions.map(({ agent }) => agent),
			);

			if (signal?.aborted) throw new Error("Subagent creation was cancelled before acceptance");
			const results = deps.group.accept(
				ctx,
				toolCallId,
				definitions.map(({ agent, task }) => ({ ...task, agent })),
			);
			return {
				content: [
					{
						type: "text",
						text: results
							.map(
								(result) =>
									`${result.shortId}: ${result.title} — accepted (${result.status}), not a completion report. ` +
									`Configured tool allowance: ${subagentToolNames(definitions.find((item) => item.agent.name === result.agent)?.agent.tools ?? []).join(", ")}; fixed built-in child tools, not full parent-tool inheritance. Effective registered tools are reported by subagent_status after startup. Use subagent_status to inspect or subagent_cancel to stop.`,
							)
							.join("\n"),
					},
				],
				details: { mode, results },
			};
		},
	});
}

export function makeSubagentControlTools(group: SubagentGroup): ToolDefinition[] {
	return [
		defineTool({
			name: "subagent_status",
			label: "Subagent status",
			description:
				"List accepted delegations owned by this parent and current branch, or inspect one short id. Machine state is separate from the agent's report; done does not prove the goal was achieved. Reading never starts or resumes a model.",
			annotations: { readOnlyHint: true, destructiveHint: false },
			parameters: Type.Object({
				id: Type.Optional(Type.String({ description: "Parent-local short id such as A1; omit to list" })),
			}),
			execute: async (_id, params, _signal, _update, ctx) => {
				const runs = group.inspect(ctx, params.id);
				return { content: [{ type: "text", text: JSON.stringify(runs) }], details: { runs } };
			},
		}),
		defineTool({
			name: "subagent_cancel",
			label: "Cancel subagent",
			description:
				"Cancel only the owned delegation identified by its short id. Waits for actual runner cleanup; completed file writes are not rolled back. It does not cancel siblings or restart the model.",
			annotations: { readOnlyHint: false, destructiveHint: true },
			parameters: Type.Object({ id: Type.String({ description: "Parent-local short id such as A1" }) }),
			execute: async (_id, params, _signal, _update, ctx) => {
				const runs = await group.cancel(ctx, params.id);
				return { content: [{ type: "text", text: JSON.stringify(runs) }], details: { runs } };
			},
		}),
	];
}

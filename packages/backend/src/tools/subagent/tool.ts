import { type AgentToolResult, defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { confirmProjectAgents, DEFAULT_AGENT, discoverAgents, findAgent } from "./agents";
import type { SubagentGroup } from "./group";
import { observeSubagent } from "./observation";
import type { SingleResult } from "./runner";

const MAX_TASKS = 5;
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
			description: `Submit up to ${MAX_TASKS} tasks; accepted tasks queue when execution slots are full. Each requires title and task; mutually exclusive with title/agent/task`,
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
			"Delegate one self-contained task to an isolated subagent with its own context window. It cannot see this conversation, spawn further subagents, push, or change Percho's own configuration.\n\nUse for work with a clear acceptance criterion: implementation, refactoring, fixing a failing suite or investigation. Include goal, relevant paths, constraints, acceptance criteria and what you already know. Do not delegate a single read or one-line answer.\n\n{title, task, agent?} accepts one task. Every item in {tasks:[...]} requires its own title and task. At most five tasks per call and five simultaneously executing tasks across this entire parent, shared by all creates and subagent_send continuations. Accepted tasks beyond available execution slots remain queued and start automatically when a slot is released. Startup, permission waits, retries and cancellation cleanup occupy a slot until actual runner cleanup finishes. Completed, failed or fully interrupted historical children do not occupy slots; deleting history is unnecessary. Do not resubmit queued work or call subagent_wait just to start it. Omit agent for the built-in worker; specify it only for a custom definition.\n\nReturns acceptance and parent-local short ids immediately, never a completion claim. Use subagent_status for state, final report and effective tools, or subagent_cancel to stop. The user can open the actual transcript. Use subagent_send to send directed information or continue the same idle child context. Use subagent_wait mainly to join multiple results before a dependent step, usually with mode all; a single child normally needs no explicit wait. Automatic terminal return does not depend on waiting; timeout does not cancel children.\n\nTerminal reports return automatically at a safe SDK boundary of this owned parent. A naturally idle parent may resume processing; busy side-effect tools are not interrupted. Machine status is separate from agent conclusions, and reports are not new user authorization. Stopped, failed, paused or untrusted parents are not restarted by child events; saved results remain readable. Explicit wait and automatic return share round delivery facts. Do not poll or retry stopped work to force delivery.\n\nThe default child inherits the parent's current active/callable development tools, including custom and MCP tools, except channel_manage, channel_post, channel_read, show_image and show_chart. Those optional collaboration/presentation tools require a custom agent that explicitly lists them; the entire subagent management family is excluded, including composition and search. ask_user is never inherited; children report open questions for the parent to ask. Custom agents can select only tools available to the parent; deny rules further reduce the loadout. Local staging and commits may be delegated for assigned files only. The working directory, Git index and branch are shared: leave shared branch switching to the parent and require explicit user authorization for destructive cleanup. Tools execute with the child's SDK context; permissions and project trust still apply and confirmations use the real UI bridge. No parent/sibling chat, thinking or channel subscriptions are copied; channels are not joined automatically.\n\nCapability summaries name effective tools and restriction reasons, rechecked at startup. The Git push prohibition, read-only Percho state and agent deny always apply, even with fullAccess or permissions.json disabled. Bash is not a filesystem sandbox; write scope is not enforced. User extension factories are not rerun. SDK ctx and pi APIs are rebound; captured module state and direct Node I/O are not isolated. Extension registration APIs are rejected during inherited execution.\n\nOptional for advanced orchestration or troubleshooting: Percho docs, tools/subagent.md.",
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
									`Effective tool allowance: ${result.tools?.join(", ")}; ${result.toolRestrictions?.join("; ")}. Rechecked at child startup; runtime permissions and project trust still apply. Use subagent_status to inspect or subagent_cancel to stop.`,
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
			name: "subagent_wait",
			label: "Wait for subagents",
			description:
				'Optional join point, primarily for combining results from multiple subagents before your next dependent step. For example, use {ids: ["A1", "A2"], mode: "all"} before reviewing both reports together. For a single child, normally continue independent work or finish your current turn: automatic terminal reports and waking a naturally idle parent do not require this tool. Do not use repeated waits as polling or to keep the parent alive.\n\nWait for any (default) or all specified owned child rounds. Duplicate ids count once. timeoutMinutes defaults to 30 and cannot exceed 30; fractions are allowed. Returns as soon as the selected condition is met, including completion, final failure or interruption after cleanup. The user can stop the wait and the parent task before the deadline.\n\nTimeout returns actual completed and pending states; it does not fail, cancel or restart children. If tasks remain pending, inspect their state and recent activity with subagent_status and decide whether to keep waiting, continue other work or interrupt them; do not blindly repeat waits. Machine done is not proof of achieving the goal; read the report separately.',
			annotations: { readOnlyHint: true, destructiveHint: false },
			parameters: Type.Object({
				ids: Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: 64 }),
				mode: Type.Optional(Type.Union([Type.Literal("any"), Type.Literal("all")])),
				timeoutMinutes: Type.Optional(
					Type.Number({
						minimum: 0,
						maximum: 30,
						default: 30,
						description:
							"Maximum wait in minutes, including fractions; defaults to 30. Zero returns immediately.",
					}),
				),
			}),
			execute: async (_id, params, signal, _update, ctx) => {
				const result = await group.wait(
					ctx,
					params.ids,
					params.mode ?? "any",
					(params.timeoutMinutes ?? 30) * 60_000,
					signal,
				);
				const details = {
					...result,
					completed: result.completed.map(observeSubagent),
					pending: result.pending.map(observeSubagent),
				};
				const text = {
					...details,
					completed: details.completed.map((run) => ({
						shortId: run.shortId,
						round: run.round,
						status: run.status,
					})),
					reports:
						"Terminal reports are attached separately at the next safe SDK context boundary; this result is not a goal-completion claim.",
				};
				return { content: [{ type: "text", text: JSON.stringify(text) }], details };
			},
		}),
		defineTool({
			name: "subagent_send",
			label: "Message subagent",
			description:
				"Send agent-provided information only to one owned delegation. A running child receives it through SDK steering after its current tools; an idle or fully interrupted child continues a new round in its original saved context. Interruption cleanup must finish first. An accepted continuation shares the parent's five execution slots and may queue until a slot is free; do not resend an accepted continuation. The short id, title and saved context stay the same; completed tools are not replayed. Missing saved context is an error, never an implicit fresh start. Acceptance is not proof of model receipt or completion. This does not grant user permission or automatically restart stopped work.",
			annotations: { readOnlyHint: false, destructiveHint: true },
			parameters: Type.Object({
				id: Type.String({ minLength: 1 }),
				message: Type.String({ minLength: 1, maxLength: 16000 }),
			}),
			execute: async (_id, params, signal, _update, ctx) => {
				if (signal?.aborted) throw new Error("Subagent message cancelled");
				if (!params.message.trim()) throw new Error("Subagent message must not be blank");
				const receipt = await group.send(ctx, params.id, params.message);
				return { content: [{ type: "text", text: JSON.stringify(receipt) }], details: receipt };
			},
		}),
		defineTool({
			name: "subagent_status",
			label: "Subagent status",
			description:
				"List accepted delegations owned by this parent and current branch, or inspect one short id. Optional round reads that saved round instead of the current round and requires id. Machine state is separate from the agent's report; done does not prove the goal was achieved. Reading never starts or resumes a model.",
			annotations: { readOnlyHint: true, destructiveHint: false },
			parameters: Type.Object({
				id: Type.Optional(Type.String({ description: "Parent-local short id such as A1; omit to list" })),
				round: Type.Optional(
					Type.Integer({ minimum: 1, description: "Owned saved round; omit for the current round" }),
				),
			}),
			execute: async (_id, params, _signal, _update, ctx) => {
				const runs = group.inspect(ctx, params.id, params.round).map(observeSubagent);
				return { content: [{ type: "text", text: JSON.stringify(runs) }], details: { runs } };
			},
		}),
		defineTool({
			name: "subagent_cancel",
			label: "Cancel subagent",
			description:
				"Interrupt only the current round of the owned delegation identified by its short id. Waits for actual runner cleanup; completed file writes are not rolled back. Siblings continue. Saved context remains available for a later explicit subagent_send after cleanup. The actual cancellation may be reported to the still-active parent; never automatically retry cancelled work.",
			annotations: { readOnlyHint: false, destructiveHint: true },
			parameters: Type.Object({ id: Type.String({ description: "Parent-local short id such as A1" }) }),
			execute: async (_id, params, _signal, _update, ctx) => {
				const runs = (await group.cancel(ctx, params.id)).map(observeSubagent);
				return { content: [{ type: "text", text: JSON.stringify(runs) }], details: { runs } };
			},
		}),
	];
}

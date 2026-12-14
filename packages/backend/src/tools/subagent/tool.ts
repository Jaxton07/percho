import { type AgentToolResult, defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type Static, type TSchema, Type } from "typebox";
import { confirmProjectAgents, DEFAULT_AGENT, discoverAgents, findAgent } from "./agents";
import type { SubagentGroup } from "./group";
import {
	commandEvidence,
	diagnosticText,
	observeSubagent,
	progressSummary,
	statusOverview,
	type WaitingReason,
} from "./observation";
import type { SingleResult } from "./runner";

// SDK errors are also visible to the parent model, including through codemode.
function delegationTool<P extends TSchema, D>(tool: ToolDefinition<P, D>) {
	return defineTool<P, D>({
		...tool,
		async execute(...args) {
			try {
				return await tool.execute(...args);
			} catch (error) {
				const diagnostic = diagnosticText(error instanceof Error ? error.message : String(error), 1000);
				if (error instanceof Error && diagnostic.text === error.message) throw error;
				throw new Error(diagnostic.text);
			}
		},
	});
}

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

function acceptanceText(results: SingleResult[]) {
	const allowances = new Map<string, string[]>();
	const rows = results.map((result) => {
		const allowance =
			"Effective tool allowance: " +
			(result.tools?.join(", ") ?? "unknown") +
			"; " +
			(result.toolRestrictions ?? []).map((reason) => diagnosticText(reason).text).join("; ");
		const ids = allowances.get(allowance) ?? [];
		ids.push(result.shortId as string);
		allowances.set(allowance, ids);
		return `${result.shortId}: ${diagnosticText(result.title ?? result.agent).text} — accepted (${result.status}, round ${result.round})`;
	});
	for (const [allowance, ids] of allowances) rows.push(`${ids.join(", ")}: ${allowance}`);
	rows.push(
		"Acceptance only. Tools rechecked at startup. Permissions and trust apply. Queued work starts automatically. Do not resubmit. Continue independent work. Reports return automatically. Use subagent_status to inspect or subagent_cancel to stop.",
	);
	return rows.join("\n");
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
	return delegationTool({
		name: "subagent",
		// 子会话会跑工具（可能改环境），权限由子会话扩展求值 → 这里如实声明为写且可破坏
		// （声明不参与本机弹窗判定：自研工具在权限门控里走「内置短路」，见 permissions/annotations.ts）
		annotations: { readOnlyHint: false, destructiveHint: true },
		label: "Subagent",
		description: [
			"Delegate substantial independent work with a clear goal, paths, constraints, known facts and acceptance checks. Children have separate context and cannot see this chat. Skip trivial tasks. Pass on the user-authorized scope separately from the current step. Preserve explicit limits without turning later authorized steps into prohibitions.",
			"Use {title, task, agent?} OR {tasks:[...]} with a title and task per item. Omit agent for worker. Up to five per call. Five execution slots per parent including continuations. Queued tasks start automatically. Never resubmit accepted work.",
			"Returns acceptance and parent-local short ids. Continue independent work. Reports arrive automatically at a safe boundary and can wake an idle parent. Stopped, failed, paused or untrusted parents stay stopped. Never poll to force delivery. Verify outcomes: reports are not new user authorization. Use subagent_status for state and reports, subagent_send to steer or continue, subagent_cancel to stop, subagent_wait to join dependencies.",
			"Workers inherit active/callable development tools including custom and MCP tools. Channels and show_image/show_chart need explicit custom selection. No nested delegation or ask_user: the parent asks. Trust, approvals, deny rules, no push and read-only Percho state still apply even with full access. Check actual tool restrictions. Bash and extension state are not isolated. Files, Git index and branch are shared. Assign disjoint files, stage/commit only assigned paths when authorized, leave branch switching to the parent and require explicit user authorization for destructive cleanup.",
			"Optional for advanced orchestration, extension inheritance or recovery: Percho docs tools/subagent.md.",
		].join("\n\n"),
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
						text: acceptanceText(results),
					},
				],
				details: { mode, results },
			};
		},
	});
}

export function makeSubagentControlTools(
	group: SubagentGroup,
	waitingReason: WaitingReason,
): ToolDefinition[] {
	return [
		delegationTool({
			name: "subagent_wait",
			label: "Wait for subagents",
			description:
				'Join multiple owned rounds before a dependent step. Use {ids: ["A1", "A2"], mode: "all"} for all reports (default any). For a single child normally continue independent work or finish your turn: automatic reports and idle wakeup do not require this tool. Do not poll. Completion includes failure and interruption. Timeout returns actual completed and pending states without cancelling or restarting children. Check status and activity before waiting again. Verify reports separately.',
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
					completed: result.completed.map((run) => observeSubagent(run, waitingReason)),
					pending: result.pending.map((run) => observeSubagent(run, waitingReason)),
				};
				const text = {
					observedAt: Date.now(),
					mode: params.mode ?? "any",
					timedOut: result.timedOut,
					completed: result.completed.map(({ shortId, round, status }) => ({ shortId, round, status })),
					pending: result.pending.map((run) => progressSummary(run, waitingReason)),
					reports:
						"Terminal reports arrive separately at the next safe boundary. Verify results before claiming success.",
					...(result.timedOut
						? {
								next: "Timeout did not cancel pending tasks. Allow approvals and automatic retries to settle. Silence alone is not failure. Do not poll or resubmit.",
							}
						: {}),
				};
				return { content: [{ type: "text", text: JSON.stringify(text) }], details };
			},
		}),
		delegationTool({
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
				const next =
					receipt.mode === "steer"
						? "Queued for steering after current tools in this round. Acceptance is not proof of receipt or completion. Do not resend."
						: "New round in the saved context. It may queue for a slot. Acceptance does not imply execution or completion. Do not resend.";
				return { content: [{ type: "text", text: JSON.stringify({ ...receipt, next }) }], details: receipt };
			},
		}),
		delegationTool({
			name: "subagent_status",
			label: "Subagent status",
			description:
				"List compact status summaries for this parent and branch. Supply one id for the full diagnostic and report. Optional round reads that saved round instead of the current round and requires id. Machine state is separate from the agent's report; done does not prove the goal was achieved. Reading never starts or resumes a model.",
			annotations: { readOnlyHint: true, destructiveHint: false },
			parameters: Type.Object({
				id: Type.Optional(
					Type.String({ minLength: 1, description: "Parent-local short id such as A1; omit to list" }),
				),
				round: Type.Optional(
					Type.Integer({ minimum: 1, description: "Owned saved round; omit for the current round" }),
				),
			}),
			execute: async (_id, params, _signal, _update, ctx) => {
				const observed = group.inspect(ctx, params.id, params.round);
				const runs = observed.map((run) => observeSubagent(run, waitingReason));
				const content = params.id ? runs : statusOverview(observed, waitingReason);
				return { content: [{ type: "text", text: JSON.stringify(content) }], details: { runs } };
			},
		}),
		delegationTool({
			name: "subagent_cancel",
			label: "Cancel subagent",
			description:
				"Interrupt only the current round of the owned delegation identified by its short id. Waits for actual runner cleanup; completed file writes are not rolled back. Siblings continue. An explicit subagent_send after cleanup requires a saved context. The actual cancellation may be reported to the still-active parent; never automatically retry cancelled work.",
			annotations: { readOnlyHint: false, destructiveHint: true },
			parameters: Type.Object({
				id: Type.String({
					minLength: 1,
					description: "Parent-local short id such as A1; use subagent_status without id to list",
				}),
			}),
			execute: async (_id, params, _signal, _update, ctx) => {
				const result = await group.cancel(ctx, params.id);
				const runs = result.runs.map((run) => observeSubagent(run, waitingReason));
				const content = result.runs.map((run) => ({
					...progressSummary(run, waitingReason),
					outcome: result.outcome,
					...(run.summary?.commands.length ? { evidence: commandEvidence(run.summary) } : {}),
					next:
						result.outcome === "already-ended"
							? "No active round was interrupted. Check its report."
							: "Cleanup complete. Completed writes were not rolled back. Siblings unaffected. Do not restart automatically.",
					context: run.sessionFile
						? "Explicit continuation requires the saved context to remain available."
						: "No saved context recorded for this round.",
				}));
				return { content: [{ type: "text", text: JSON.stringify(content) }], details: { runs } };
			},
		}),
	];
}

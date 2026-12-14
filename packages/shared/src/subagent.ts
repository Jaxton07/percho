/**
 * 子代理运行数据提取（跨进程共用）：从 subagent 工具结果的 details 结构检测运行组。
 * 从 session.ts 拆出（session.ts 回归纯类型 + 消息 union 定义）。
 */
export interface SubagentRunSummary {
	changedFiles: Array<{ path: string; added: number; removed: number }>;
	/** 旧版未记录 outcome，isError 为 false 也可能缺少执行结果。 */
	commands: Array<{
		command: string;
		isError: boolean;
		outcome?: "succeeded" | "failed" | "interrupted" | "unknown";
	}>;
	failedCommands: number;
	durationMs: number;
}

export const SUBAGENT_REPORT_CUSTOM_TYPE = "percho-subagent-report";
export const SUBAGENT_REPORT_BLOCKED_NOTICE = "subagent-report-delivery-paused";

export type SubagentRunStatus =
	| "queued"
	| "starting"
	| "running"
	| "waiting"
	| "retrying"
	| "cancelling"
	| "done"
	| "failed"
	| "aborted"
	| "interrupted";

export interface SubagentActivity {
	scope: "current-round";
	lastActivityAt: number;
	truncated: boolean;
	events: Array<{ at: number; event: string; tool?: string; text?: string; isError?: boolean }>;
}
export interface SubagentObservedUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	contextPeak: number;
	estimatedCostUsd: number;
}
export function readSubagentActivity(value: unknown): SubagentActivity | undefined {
	const a = value as SubagentActivity | undefined;
	if (
		a?.scope !== "current-round" ||
		typeof a.lastActivityAt !== "number" ||
		!Number.isFinite(a.lastActivityAt) ||
		!Array.isArray(a.events) ||
		a.events.length > 20
	)
		return;
	if (
		!a.events.every(
			(e) =>
				e &&
				typeof e.at === "number" &&
				Number.isFinite(e.at) &&
				typeof e.event === "string" &&
				(e.tool === undefined || typeof e.tool === "string") &&
				(e.text === undefined || typeof e.text === "string") &&
				(e.isError === undefined || typeof e.isError === "boolean"),
		)
	)
		return;
	return {
		scope: "current-round",
		lastActivityAt: a.lastActivityAt,
		truncated:
			a.truncated === true ||
			a.events.some((e) => e.event.length > 80 || (e.tool?.length ?? 0) > 120 || (e.text?.length ?? 0) > 400),
		events: a.events.map((e) => ({
			at: e.at,
			event: e.event.slice(0, 80),
			...(e.tool ? { tool: e.tool.slice(0, 120) } : {}),
			...(e.text ? { text: e.text.slice(0, 400) } : {}),
			...(typeof e.isError === "boolean" ? { isError: e.isError } : {}),
		})),
	};
}
export function readSubagentObservedUsage(value: unknown): SubagentObservedUsage | undefined {
	const u = value as SubagentObservedUsage | undefined;
	if (
		!u ||
		![u.input, u.output, u.cacheRead, u.cacheWrite, u.contextPeak, u.estimatedCostUsd].every(
			(n) => typeof n === "number" && Number.isFinite(n) && n >= 0,
		)
	)
		return;
	return {
		input: u.input,
		output: u.output,
		cacheRead: u.cacheRead,
		cacheWrite: u.cacheWrite,
		contextPeak: u.contextPeak,
		estimatedCostUsd: u.estimatedCostUsd,
	};
}

export function isActiveSubagent(status: SubagentRunStatus): boolean {
	return (
		status === "queued" ||
		status === "starting" ||
		status === "running" ||
		status === "cancelling" ||
		status === "waiting" ||
		status === "retrying"
	);
}

export function subagentUiStatus(status: SubagentRunStatus): Exclude<SubagentRunStatus, "failed"> | "error" {
	return status === "failed" ? "error" : status;
}

/** 子代理运行结果（扩展 subagent 工具 details 提取，独立消息展示用） */
export interface SubagentRunData {
	cancellation?: "user" | "parent";
	activity?: SubagentActivity;
	usage?: SubagentObservedUsage;
	/** Only built-in accepted delegations have control identities; legacy results do not. */
	shortId?: string;
	parentSessionId?: string;
	childSessionId?: string;
	round?: number;
	report?: string;
	error?: string;
	/** Available inherited tools, rechecked against the actual child at startup. */
	tools?: string[];
	toolRestrictions?: string[];
	/** 子代理名（如 reviewer / scout） */
	agent: string;
	/** Accepted short title for new tasks; absent in older or third-party records. */
	title?: string;
	task?: string;
	status: SubagentRunStatus;
	summary?: SubagentRunSummary;
	index?: number;
	model?: string;
	/** 子会话实际生效的思考档位（单次运行元信息） */
	thinkingLevel?: string;
	/** 子代理消耗的 token 数 */
	tokens?: number;
	/** 非 0 表示子代理执行出错 */
	exitCode?: number;
	/** 产物目录 */
	artifactsDir?: string;
	/** 子代理会话文件路径（点击可打开完整对话） */
	sessionFile?: string;
}

/**
 * subagent 家族工具名判定（互斥/接管 badge 的单一来源）：
 * 内置同名工具 `subagent` + 第三方家族配套 `subagent_*`（wait/status 等）。
 */
export function isSubagentToolName(name: string): boolean {
	return name === "subagent" || name.startsWith("subagent_");
}

/**
 * 从工具结果 details 提取子代理运行数据。
 * 结构检测（不依赖工具名）：details.results 数组且至少一项带 agent/sessionFile → 返回运行组，否则 null。
 * 兼容 pi-subagents 及遵循同约定的社区扩展：
 * - 同步/foreground：details.results[]（agent/task/exitCode/usage/model/artifactPaths.jsonlPath）
 * - 后台并行：subagent_wait 的 details.completions[].results[]（agent/success/artifactPaths.outputPath 可能是子会话 jsonl）
 */
export function extractSubagentRuns(details: unknown): SubagentRunData[] | null {
	const d = details as
		| {
				results?: unknown[];
				completions?: unknown[];
				artifacts?: { dir?: unknown };
		  }
		| null
		| undefined;
	if (!d) return null;
	const runs: SubagentRunData[] = [];
	const artifactsDir = typeof d.artifacts?.dir === "string" ? d.artifacts.dir : undefined;

	const pushRun = (
		agent: unknown,
		rest: {
			shortId?: unknown;
			parentSessionId?: unknown;
			childSessionId?: unknown;
			round?: unknown;
			cancellation?: unknown;
			report?: unknown;
			tools?: unknown;
			activity?: unknown;
			usage?: unknown;
			toolRestrictions?: unknown;
			status?: unknown;
			summary?: unknown;
			index?: unknown;
			task?: unknown;
			title?: unknown;
			model?: unknown;
			thinkingLevel?: unknown;
			exitCode?: unknown;
			error?: unknown;
			sessionFile?: unknown;
			tokens?: unknown;
		},
	) => {
		if (typeof agent !== "string") return;
		const sessionFile = typeof rest.sessionFile === "string" ? rest.sessionFile : undefined;
		const task = typeof rest.task === "string" && rest.task.length > 0 ? rest.task : undefined;
		const exitCode = typeof rest.exitCode === "number" ? rest.exitCode : undefined;
		const error = typeof rest.error === "string" && rest.error.length > 0 ? rest.error : undefined;
		const activity = readSubagentActivity(rest.activity),
			usage = readSubagentObservedUsage(rest.usage);
		runs.push({
			agent,
			...(activity ? { activity } : {}),
			...(usage ? { usage } : {}),
			...(typeof rest.shortId === "string" ? { shortId: rest.shortId } : {}),
			...(typeof rest.parentSessionId === "string" ? { parentSessionId: rest.parentSessionId } : {}),
			...(typeof rest.childSessionId === "string" ? { childSessionId: rest.childSessionId } : {}),
			...(typeof rest.round === "number" ? { round: rest.round } : {}),
			...(rest.cancellation === "user" || rest.cancellation === "parent"
				? { cancellation: rest.cancellation }
				: {}),
			...(typeof rest.report === "string" ? { report: rest.report } : {}),
			...(error ? { error } : {}),
			...(Array.isArray(rest.tools) && rest.tools.every((tool) => typeof tool === "string")
				? { tools: rest.tools as string[] }
				: {}),
			...(Array.isArray(rest.toolRestrictions) &&
			rest.toolRestrictions.every((item) => typeof item === "string")
				? { toolRestrictions: rest.toolRestrictions as string[] }
				: {}),
			...(typeof rest.title === "string" && rest.title.length > 0 ? { title: rest.title } : {}),
			task,
			status:
				rest.status === "done" ||
				rest.status === "failed" ||
				rest.status === "aborted" ||
				rest.status === "queued" ||
				rest.status === "running" ||
				rest.status === "starting" ||
				rest.status === "waiting" ||
				rest.status === "retrying" ||
				rest.status === "cancelling" ||
				rest.status === "interrupted"
					? rest.status
					: (exitCode != null && exitCode !== 0) || error
						? "failed"
						: "done",
			...(rest.summary && typeof rest.summary === "object"
				? { summary: rest.summary as SubagentRunSummary }
				: {}),
			...(typeof rest.index === "number" ? { index: rest.index } : {}),
			model: typeof rest.model === "string" ? rest.model : undefined,
			thinkingLevel: typeof rest.thinkingLevel === "string" ? rest.thinkingLevel : undefined,
			tokens: typeof rest.tokens === "number" ? rest.tokens : undefined,
			exitCode,
			artifactsDir,
			sessionFile,
		});
	};

	// 后台并行完成：subagent_wait 的 completions（子代理会话文件可能在 artifactPaths.outputPath，须以 .jsonl 结尾）
	const completions = Array.isArray(d.completions) ? d.completions : [];
	for (const rawCompletion of completions) {
		const completion = rawCompletion as
			| { agent?: unknown; success?: unknown; results?: unknown[] }
			| undefined;
		if (!completion || !Array.isArray(completion.results)) continue;
		for (const rawChild of completion.results) {
			const child = rawChild as
				| {
						agent?: unknown;
						success?: unknown;
						error?: unknown;
						artifactPaths?: { jsonlPath?: unknown; outputPath?: unknown };
				  }
				| undefined;
			if (!child) continue;
			const outputPath =
				typeof child.artifactPaths?.outputPath === "string" ? child.artifactPaths.outputPath : undefined;
			const jsonlPath =
				typeof child.artifactPaths?.jsonlPath === "string" ? child.artifactPaths.jsonlPath : undefined;
			const sessionFile = jsonlPath ?? (outputPath?.endsWith(".jsonl") ? outputPath : undefined);
			pushRun(child.agent, {
				error: child.error,
				sessionFile,
				exitCode: child.success === false ? 1 : undefined,
			});
		}
	}

	// 同步/foreground：details.results[]（会话文件在 artifactPaths.jsonlPath）
	const results = Array.isArray(d.results) ? d.results : [];
	for (const raw of results) {
		const r = raw as Record<string, unknown>;
		const agent = typeof r.agent === "string" ? r.agent : undefined;
		const sessionFile = typeof r.sessionFile === "string" ? r.sessionFile : undefined;
		if (!agent && !sessionFile) continue;
		const artifactPaths = r.artifactPaths as { jsonlPath?: unknown } | undefined;
		const usage = r.usage as
			| {
					totalTokens?: { tokens?: unknown };
					tokens?: unknown;
					input?: unknown;
					output?: unknown;
					cacheRead?: unknown;
					cacheWrite?: unknown;
					cost?: unknown;
			  }
			| undefined;
		const progress = r.progressSummary as { tokens?: unknown } | undefined;
		const totalTokens = r.totalTokens as { tokens?: unknown } | undefined;
		const tokenValue =
			usage?.totalTokens?.tokens ??
			usage?.tokens ??
			(typeof usage?.input === "number" && typeof usage?.output === "number"
				? usage.input + usage.output
				: undefined) ??
			progress?.tokens ??
			totalTokens?.tokens;
		const exitCode = typeof r.exitCode === "number" ? r.exitCode : undefined;
		const error = typeof r.error === "string" && r.error.length > 0 ? r.error : undefined;
		pushRun(agent ?? sessionFile ?? "subagent", {
			activity: r.activity,
			usage: usage
				? {
						input: usage.input,
						output: usage.output,
						cacheRead: usage.cacheRead,
						cacheWrite: usage.cacheWrite,
						contextPeak: usage.totalTokens?.tokens,
						estimatedCostUsd: usage.cost,
					}
				: undefined,
			shortId: r.shortId,
			parentSessionId: r.parentSessionId,
			childSessionId: r.childSessionId,
			round: r.round,
			cancellation: r.cancellation,
			report: r.content,
			tools: r.tools,
			toolRestrictions: r.toolRestrictions,
			title: r.title,
			status: r.status,
			summary: r.summary,
			index: r.index,
			task: r.task,
			model: r.model,
			thinkingLevel: r.thinkingLevel,
			exitCode,
			error,
			sessionFile:
				sessionFile ?? (typeof artifactPaths?.jsonlPath === "string" ? artifactPaths.jsonlPath : undefined),
			tokens: tokenValue,
		});
	}
	return runs.length > 0 ? runs : null;
}

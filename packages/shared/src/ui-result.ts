import { type ChartResult, readChartDetails } from "./chart";
import { type DisplayImage, displayImagesFromDetails } from "./display-image";
import {
	extractSubagentRuns,
	isActiveSubagent,
	readSubagentActivity,
	readSubagentObservedUsage,
	type SubagentRunData,
	type SubagentRunStatus,
	type SubagentRunSummary,
} from "./subagent";
import { extractTodos, type TodoItem } from "./todo";

/** UI-only results. These custom entries never become model messages. */
export const UI_RESULT_CUSTOM_TYPE = "percho-ui-result";
export const UI_RESULT_VERSION = 1;
export type UiResultPayload =
	| { kind: "subagent"; runs: SubagentRunData[] }
	| { kind: "todo"; todos: TodoItem[] }
	| { kind: "image"; images: DisplayImage[]; paths: string[] }
	| { kind: "chart"; chart: ChartResult };

export interface UiResult {
	version: typeof UI_RESULT_VERSION;
	sourceEntryId: string;
	rootToolCallId: string;
	toolCallId: string;
	order: number;
	timestamp: number;
	payload: UiResultPayload;
}

/** Whitelist the fields the UI consumes, not the tool's arbitrary details/report. */
export function extractUiResult(
	toolName: string,
	details: unknown,
	isError: boolean,
): UiResultPayload | null {
	if (toolName === "subagent") {
		const runs = extractSubagentRuns(details);
		return runs?.length ? readPayload({ kind: "subagent", runs }) : null;
	}
	if (isError) return null;
	if (toolName === "todo") {
		const todos = extractTodos(details);
		return todos ? { kind: "todo", todos } : null;
	}
	if (toolName === "show_image") {
		const shown = displayImagesFromDetails(details);
		return shown ? { kind: "image", ...shown } : null;
	}
	if (toolName === "show_chart") {
		const chart = readChartDetails(details);
		return chart ? { kind: "chart", chart } : null;
	}
	return null;
}

const SUBAGENT_STATUSES: readonly SubagentRunStatus[] = [
	"queued",
	"starting",
	"running",
	"waiting",
	"retrying",
	"cancelling",
	"done",
	"failed",
	"aborted",
	"interrupted",
];
function readSummary(value: unknown): SubagentRunSummary | undefined {
	if (!value || typeof value !== "object") return;
	const s = value as SubagentRunSummary;
	if (
		!Array.isArray(s.changedFiles) ||
		!Array.isArray(s.commands) ||
		!s.commands.every((c) => c && typeof c.command === "string" && typeof c.isError === "boolean") ||
		!Number.isFinite(s.durationMs) ||
		!Number.isSafeInteger(s.failedCommands)
	)
		return;
	if (
		!s.changedFiles.every(
			(f) =>
				f && typeof f.path === "string" && Number.isSafeInteger(f.added) && Number.isSafeInteger(f.removed),
		)
	)
		return;
	return {
		durationMs: s.durationMs,
		failedCommands: s.failedCommands,
		commands: s.commands.map(({ command, isError, outcome }) => ({
			command,
			isError,
			...(outcome === "succeeded" ||
			outcome === "failed" ||
			outcome === "interrupted" ||
			outcome === "unknown"
				? { outcome }
				: {}),
		})),
		changedFiles: s.changedFiles.map((f) => ({ path: f.path, added: f.added, removed: f.removed })),
	};
}
function readPayload(value: unknown): UiResultPayload | null {
	if (!value || typeof value !== "object") return null;
	const p = value as Record<string, unknown>;
	if (p.kind === "subagent") {
		if (!Array.isArray(p.runs) || !p.runs.length) return null;
		const runs: SubagentRunData[] = [];
		for (const raw of p.runs) {
			if (!raw || typeof raw !== "object") return null;
			const r = raw as SubagentRunData;
			if (typeof r.agent !== "string" || !SUBAGENT_STATUSES.includes(r.status)) return null;
			const summary = readSummary(r.summary);
			const activity = readSubagentActivity(r.activity),
				usage = readSubagentObservedUsage(r.usage);
			runs.push({
				agent: r.agent,
				...(activity ? { activity } : {}),
				...(usage ? { usage } : {}),
				...(typeof r.shortId === "string" ? { shortId: r.shortId } : {}),
				...(typeof r.parentSessionId === "string" ? { parentSessionId: r.parentSessionId } : {}),
				...(typeof r.childSessionId === "string" ? { childSessionId: r.childSessionId } : {}),
				...(typeof r.round === "number" ? { round: r.round } : {}),
				...(r.cancellation === "user" || r.cancellation === "parent" ? { cancellation: r.cancellation } : {}),
				...(typeof r.report === "string" ? { report: r.report } : {}),
				...(typeof r.error === "string" ? { error: r.error } : {}),
				...(Array.isArray(r.tools) && r.tools.every((tool) => typeof tool === "string")
					? { tools: [...r.tools] }
					: {}),
				...(Array.isArray(r.toolRestrictions) && r.toolRestrictions.every((item) => typeof item === "string")
					? { toolRestrictions: [...r.toolRestrictions] }
					: {}),
				...(typeof r.title === "string" ? { title: r.title } : {}),
				status: r.status,
				...(typeof r.task === "string" ? { task: r.task } : {}),
				...(typeof r.index === "number" ? { index: r.index } : {}),
				...(typeof r.model === "string" ? { model: r.model } : {}),
				...(typeof r.thinkingLevel === "string" ? { thinkingLevel: r.thinkingLevel } : {}),
				...(typeof r.tokens === "number" ? { tokens: r.tokens } : {}),
				...(typeof r.exitCode === "number" ? { exitCode: r.exitCode } : {}),
				...(typeof r.sessionFile === "string" ? { sessionFile: r.sessionFile } : {}),
				...(typeof r.artifactsDir === "string" ? { artifactsDir: r.artifactsDir } : {}),
				...(summary ? { summary } : {}),
			});
		}
		return { kind: "subagent", runs };
	}
	if (p.kind === "todo") {
		const todos = extractTodos(p);
		return todos && Array.isArray(p.todos) && todos.length === p.todos.length
			? { kind: "todo", todos }
			: null;
	}
	return extractUiResult(
		p.kind === "image" ? "show_image" : p.kind === "chart" ? "show_chart" : p.kind === "todo" ? "todo" : "",
		p,
		false,
	);
}

export function readUiResult(value: unknown): UiResult | null {
	if (!value || typeof value !== "object") return null;
	const r = value as UiResult;
	if (
		r.version !== UI_RESULT_VERSION ||
		typeof r.sourceEntryId !== "string" ||
		!r.sourceEntryId ||
		typeof r.rootToolCallId !== "string" ||
		!r.rootToolCallId ||
		typeof r.toolCallId !== "string" ||
		!r.toolCallId ||
		!Number.isSafeInteger(r.order) ||
		r.order < 0 ||
		!Number.isFinite(r.timestamp)
	)
		return null;
	const payload = readPayload(r.payload);
	return payload
		? {
				version: UI_RESULT_VERSION,
				sourceEntryId: r.sourceEntryId,
				rootToolCallId: r.rootToolCallId,
				toolCallId: r.toolCallId,
				order: r.order,
				timestamp: r.timestamp,
				payload,
			}
		: null;
}

export function readUiResultEntry(entry: unknown): UiResult | null {
	if (!entry || typeof entry !== "object") return null;
	const e = entry as { type?: unknown; customType?: unknown; data?: unknown };
	return e.type === "custom" && e.customType === UI_RESULT_CUSTOM_TYPE ? readUiResult(e.data) : null;
}

type UiResultRecord = { entryId: string; data: UiResult };
type UiResultSources = Map<string, Map<string, string>>;

function readAuthenticatedResult(raw: unknown, calls: UiResultSources): UiResultRecord | null {
	const e = raw as { id?: string; type?: string; message?: { role?: string; content?: unknown } };
	if (e.type === "message" && e.id && e.message?.role === "assistant" && Array.isArray(e.message.content)) {
		const tools = e.message.content.filter((block) => block?.type === "toolCall");
		if (tools.length) calls.set(e.id, new Map(tools.map((block) => [block.id, block.name])));
	}
	const data = readUiResultEntry(raw);
	if (!data) return null;
	const rootName = calls.get(data.sourceEntryId)?.get(data.rootToolCallId);
	const nested = data.toolCallId !== data.rootToolCallId;
	if (
		nested
			? rootName !== "codemode" || !data.toolCallId.startsWith(`${data.rootToolCallId}/`)
			: !(
					(rootName === "todo" && data.payload.kind === "todo") ||
					(rootName === "subagent" && data.payload.kind === "subagent")
				)
	)
		return null;
	return { entryId: (raw as { id: string }).id, data };
}

/** All authenticated records, including the original individual rounds. */
export function uiResultHistory(entries: readonly unknown[]): UiResultRecord[] {
	const calls: UiResultSources = new Map();
	return entries.flatMap((entry) => {
		const record = readAuthenticatedResult(entry, calls);
		return record ? [record] : [];
	});
}

/** Pure incremental interpretation; no SDK, IO, global state or historical payload copies. */
export class UiResultProjection {
	private readonly calls: UiResultSources = new Map();
	private readonly latest = new Map<string, UiResultRecord>();

	hasSource(entryId: string): boolean {
		return this.calls.has(entryId);
	}

	append(entry: unknown): void {
		const record = readAuthenticatedResult(entry, this.calls);
		if (!record) return;
		const { data } = record;
		const key = `${data.sourceEntryId}:${data.toolCallId}`;
		const previous = this.latest.get(key);
		if (!previous) {
			this.latest.set(key, record);
		} else if (data.payload.kind === "subagent" && data.payload.runs.every((run) => run.shortId)) {
			const earlier = previous.data;
			const previousRuns = earlier.payload.kind === "subagent" ? earlier.payload.runs : [];
			const runs = data.payload.runs.map((run) => {
				const prior = previousRuns.find((candidate) => candidate.shortId === run.shortId);
				return prior &&
					((prior.round ?? 0) > (run.round ?? 0) ||
						(prior.round === run.round && !isActiveSubagent(prior.status) && isActiveSubagent(run.status)))
					? prior
					: run;
			});
			this.latest.set(key, {
				entryId: record.entryId,
				data: {
					...data,
					timestamp: Math.max(earlier.timestamp, data.timestamp),
					payload: { kind: "subagent", runs },
				},
			});
		}
	}

	values(): UiResultRecord[] {
		return [...this.latest.values()];
	}
}

/** Current projection and runtime progress share the same source and round rules. */
export function uiResultEntries(entries: readonly unknown[]): UiResultRecord[] {
	const projection = new UiResultProjection();
	for (const entry of entries) projection.append(entry);
	return projection.values();
}

/** Successful snapshots supersede their later SDK toolResult copies, including explicit []. */
export function todosFromBranch(entries: readonly unknown[]): TodoItem[] {
	const snapshots = uiResultEntries(entries).filter((r) => r.data.payload.kind === "todo");
	const byEntry = new Map(snapshots.map((r) => [r.entryId, r.data]));
	const covered = new Set(snapshots.map((r) => `${r.data.sourceEntryId}:${r.data.toolCallId}`));
	let source = "";
	let todos: TodoItem[] = [];
	for (const raw of entries) {
		const e = raw as {
			id: string;
			type?: string;
			message?: {
				role?: string;
				toolName?: string;
				toolCallId?: string;
				isError?: boolean;
				details?: unknown;
			};
		};
		const snapshot = byEntry.get(e.id);
		if (snapshot?.payload.kind === "todo") todos = snapshot.payload.todos;
		if (e.type !== "message") continue;
		const m = e.message;
		if (m?.role === "assistant") source = e.id;
		if (
			m?.role === "toolResult" &&
			m.toolName === "todo" &&
			!m.isError &&
			!covered.has(`${source}:${m.toolCallId}`)
		) {
			const next = extractTodos(m.details);
			if (next) todos = next;
		}
	}
	return todos;
}

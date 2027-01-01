import type { SessionModelRef } from "./session";
import type { ThinkingLevel } from "./thinking";

export const MEMORY_QUERY_TIMEOUT_MINUTES = 30;
export const MEMORY_PLAN_ID = "percho-memory-daily";
export type MemoryKind = "save" | "query" | "consolidate" | "backfill";
export type MemoryStatus = "queued" | "running" | "paused" | "failed" | "done" | "interrupted";
export interface MemorySource {
	sessionId: string;
	entryId: string;
	callId: string;
	toolCallId: string;
	cwd: string;
	timestamp: number;
}
export interface MemorySettings {
	enabled: boolean;
	model?: SessionModelRef;
	thinkingLevel?: ThinkingLevel;
}
export interface MemoryAttempt {
	sessionId: string;
	model: string;
	startedAt: number;
	endedAt?: number;
	tokens: number;
	cost?: number;
	error?: string;
}
export interface MemoryTask {
	id: string;
	kind: MemoryKind;
	status: MemoryStatus;
	createdAt: number;
	endedAt?: number;
	source?: MemorySource;
	runId?: string;
	content?: string;
	from?: number;
	to?: number;
	outcomes?: string[];
	approvedModel?: SessionModelRef;
	outcome?: "written" | "existing" | "declined";
	/** A negative signal only. Reading some history does not prove the requested quote. */
	readHistory?: boolean;
	queryIssue?: "timeout" | "cancelled" | "empty" | "truncated" | "unavailable";
	summary?: string;
	error?: string;
	completed: number;
	total: number;
	attempts: MemoryAttempt[];
	changed: string[];
	commit?: string;
}
export interface MemorySnapshot {
	settings: MemorySettings;
	directory: string;
	git: boolean;
	tasks: MemoryTask[];
}
export type MemoryRange = 7 | 30 | "all";
export interface MemoryPreview {
	range: MemoryRange;
	from: number;
	to: number;
	count: number;
	model: string;
}
export type MemoryCommand =
	| { action: "enable" | "disable" | "consolidate" }
	| { action: "time"; time: string }
	| { action: "configure"; model?: SessionModelRef; thinkingLevel?: ThinkingLevel }
	| { action: "backfill"; preview: MemoryPreview }
	| { action: "pause"; taskId: string }
	| { action: "resume" | "retry"; taskId: string; approvedModel?: SessionModelRef };
export interface MemoryLogEntry {
	role: "user" | "assistant" | "tool";
	text: string;
}

export function readMemoryTaskId(tool: string, details: unknown) {
	if (
		(tool === "memory_save" || tool === "memory_query") &&
		details &&
		typeof details === "object" &&
		"memoryTaskId" in details &&
		typeof details.memoryTaskId === "string"
	)
		return details.memoryTaskId;
}

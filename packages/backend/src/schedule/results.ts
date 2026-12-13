import { type ScheduleRun, type SessionEvent, scheduleIssue } from "@percho/shared";
import type { AssistantMessage, SessionEntry } from "../pi-backend";
import { scheduledRunId } from "./admission";

type Result = Pick<ScheduleRun, "status" | "summary">;
function resultOf(message: AssistantMessage): Result | undefined {
	switch (message.stopReason) {
		case "aborted":
			return { status: "stopped" };
		case "error":
			return { status: "failed", summary: message.errorMessage?.slice(0, 300) };
		case "length":
			return { status: "failed", summary: scheduleIssue("outputLimit") };
		case "stop":
			if (message.content.some((part) => part.type === "toolCall")) return;
			return {
				status: "done",
				summary: message.content
					.filter((part) => part.type === "text")
					.map((part) => part.text)
					.join(" ")
					.trim()
					.replace(/\s+/g, " ")
					.slice(0, 300),
			};
	}
}

interface ScheduledTurn {
	preparing: Set<string>;
	runs: Map<string, string>;
	waiting: Set<string>;
	failures: Map<string, string>;
	answered: Map<string, Result>;
	result?: Result;
	guardFailed?: boolean;
	ended?: boolean;
}

/** One response can answer several alarms. Keep completed batches separate until
 * the SDK settles: a later follow-up in this same busy interval has its own result. */
export class ScheduledTurns {
	private readonly turns = new Map<string, ScheduledTurn>();
	constructor(private readonly update: (runId: string, patch: Partial<ScheduleRun>) => void) {}

	prepare(sessionId: string, runId: string) {
		let turn = this.turns.get(sessionId);
		if (!turn) {
			turn = {
				preparing: new Set(),
				runs: new Map(),
				waiting: new Set(),
				failures: new Map(),
				answered: new Map(),
			};
			this.turns.set(sessionId, turn);
		}
		turn.preparing.add(runId);
		return turn;
	}

	reject(sessionId: string, runId: string) {
		const turn = this.turns.get(sessionId);
		if (!turn) return;
		turn.preparing.delete(runId);
		if (!turn.preparing.size && !turn.runs.size && !turn.answered.size) this.turns.delete(sessionId);
	}

	start(sessionId: string, run: ScheduleRun) {
		const turn = this.prepare(sessionId, run.id);
		turn.preparing.delete(run.id);
		turn.runs.set(run.id, run.planId);
	}

	owns(sessionId: string) {
		const turn = this.turns.get(sessionId);
		return Boolean(turn && (turn.runs.size || turn.preparing.size));
	}

	plans(sessionId: string) {
		return new Set(this.turns.get(sessionId)?.runs.values());
	}

	fail(sessionId: string, planId: string, reason: string) {
		const turn = this.turns.get(sessionId);
		if (!turn || !this.plans(sessionId).has(planId) || !reason.trim())
			throw new Error("Specify a task from this scheduled turn and a reason");
		turn.failures.set(planId, reason.trim().slice(0, 300));
	}

	interaction(sessionId: string, requestId: string, pending: boolean) {
		const turn = this.turns.get(sessionId);
		if (!turn) return;
		const wasWaiting = turn.waiting.size > 0;
		if (pending) turn.waiting.add(requestId);
		else turn.waiting.delete(requestId);
		const isWaiting = turn.waiting.size > 0;
		if (wasWaiting === isWaiting) return;
		// Extensions may require input before the SDK commits its first user entry.
		for (const id of turn.preparing) this.update(id, { status: pending ? "approval" : "queued" });
		for (const id of turn.runs.keys()) this.update(id, { status: pending ? "approval" : "running" });
	}

	private collect(turn: ScheduledTurn, result: Result) {
		for (const [id, planId] of turn.runs) {
			const failure = turn.failures.get(planId);
			turn.answered.set(
				id,
				failure && result.status === "done" ? { status: "failed", summary: failure } : result,
			);
		}
		turn.runs.clear();
		turn.failures.clear();
		turn.result = undefined;
	}

	/** Observe after ordinary notification routing so the last event is still suppressed. */
	record(sessionId: string, event: SessionEvent) {
		const turn = this.turns.get(sessionId);
		if (!turn) return;
		if (event.type === "turn_start" && turn.result?.status === "done") this.collect(turn, turn.result);
		if (event.type === "turn_end" && event.message.role === "assistant")
			turn.result = resultOf(event.message);
		if (event.type === "agent_end") {
			turn.ended = !event.willRetry;
			if (event.willRetry) turn.result = undefined;
		}
		if (event.type === "stream_guard_tripped") turn.guardFailed = true;
		if (event.type === "agent_settled") {
			const result: Result = turn.guardFailed
				? { status: "failed", summary: scheduleIssue("interrupted") }
				: event.aborted
					? { status: "stopped" }
					: turn.ended && turn.result
						? turn.result
						: { status: "failed", summary: scheduleIssue("noAnswer") };
			this.collect(turn, result);
			for (const [id, answer] of turn.answered) this.update(id, answer);
			this.turns.delete(sessionId);
		}
	}
}

/** Read only committed SDK entries. Never open a live session, execute extensions or
 * infer success from a later, unrelated answer. Forked/ambiguous history fails closed. */
export function recoverResult(run: ScheduleRun, entries: SessionEntry[]): Partial<ScheduleRun> | undefined {
	const user = entries.find((e) => e.type === "message" && scheduledRunId(e.message) === run.id);
	if (user?.type !== "message" || user.message.role !== "user" || (run.entryId && user.id !== run.entryId))
		return;
	const seen = new Set<string>();
	// Walk the unique continuation from that exact entry, including intervening
	// metadata, up to a final answer or the next independent conversation.
	const branches = new Map<string, (typeof entries)[number][]>();
	for (const entry of entries) {
		if (!entry.parentId) continue;
		const list = branches.get(entry.parentId) ?? [];
		list.push(entry);
		branches.set(entry.parentId, list);
	}
	let parent = user.id;
	let assistantSeen = false;
	let failure: string | undefined;
	while (!seen.has(parent)) {
		seen.add(parent);
		const next = branches.get(parent);
		if (next?.length !== 1) return;
		const entry = next[0];
		if (!entry) return;
		parent = entry.id;
		if (entry.type === "context_edit" && entry.targetId === user.id) {
			// A withdrawn, already published SDK follow-up has no claim on the
			// response to the remaining inputs in the same batch.
			if (entry.replacement !== null) return;
			return { status: "stopped", endedAt: Date.parse(entry.timestamp) };
		}
		if (entry.type !== "message") continue;
		const message = entry.message;
		if (message.role === "user" && assistantSeen) return;
		if (message.role === "toolResult" && !message.isError && message.toolName === "report_schedule_failure") {
			const details = message.details as { planId?: string; reason?: string } | undefined;
			if (details?.planId === run.planId && typeof details.reason === "string") failure = details.reason;
		}
		if (message.role !== "assistant") continue;
		assistantSeen = true;
		const result = resultOf(message);
		if (!result) continue;
		if (result.status === "failed" && branches.has(parent)) continue; // possible retry
		return {
			...result,
			...(failure && result.status === "done" ? { status: "failed" as const, summary: failure } : {}),
			endedAt: Date.parse(entry.timestamp),
			entryId: user.id,
			messageTimestamp: user.message.timestamp,
		};
	}
}

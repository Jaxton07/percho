import { type ScheduleRun, type SessionEvent, scheduleIssue } from "@percho/shared";
import type { AgentSession, AssistantMessage } from "../pi-backend";
import { scheduledRunId } from "./admission";

type Result = Pick<ScheduleRun, "status" | "summary">;
export function resultOf(message: AssistantMessage): Result | undefined {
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
	preparing: Map<string, string>;
	runs: Map<string, string>;
	waiting: Set<string>;
	failures: Map<string, string>;
	answered: Map<string, Result>;
	message?: AssistantMessage;
	guardFailed?: boolean;
	ended?: boolean;
}

/** One response can answer several alarms. Keep completed batches separate until
 * the SDK settles: a later follow-up in this same busy interval has its own result. */
export class ScheduledTurns {
	private readonly turns = new Map<string, ScheduledTurn>();
	constructor(private readonly update: (runId: string, patch: Partial<ScheduleRun>) => void) {}

	prepare(sessionId: string, run: ScheduleRun) {
		let turn = this.turns.get(sessionId);
		if (!turn) {
			turn = {
				preparing: new Map(),
				runs: new Map(),
				waiting: new Set(),
				failures: new Map(),
				answered: new Map(),
			};
			this.turns.set(sessionId, turn);
		}
		turn.preparing.set(run.id, run.planId);
		return turn;
	}

	reject(sessionId: string, runId: string) {
		const turn = this.turns.get(sessionId);
		if (!turn) return;
		turn.preparing.delete(runId);
		if (!turn.preparing.size && !turn.runs.size && !turn.answered.size) this.turns.delete(sessionId);
	}

	start(sessionId: string, run: ScheduleRun) {
		const turn = this.prepare(sessionId, run);
		turn.preparing.delete(run.id);
		turn.runs.set(run.id, run.planId);
	}

	owns(sessionId: string) {
		const turn = this.turns.get(sessionId);
		return Boolean(turn && (turn.runs.size || turn.preparing.size));
	}

	/** Annotate only active scheduled inputs in the model request, never the SDK
	 * transcript or subsequent human questions in the same conversation. */
	requestContext(sessionId: string, messages: AgentSession["agent"]["state"]["messages"]) {
		const turn = this.turns.get(sessionId);
		if (!turn || (!turn.preparing.size && !turn.runs.size)) return messages;
		const result: typeof messages = [];
		for (const message of messages) {
			const id = scheduledRunId(message);
			const plan = id && (turn.preparing.get(id) ?? turn.runs.get(id));
			if (plan && message.role === "user")
				result.push({
					role: "system",
					content: `Scheduled run for planId ${JSON.stringify(plan)}: the next input is automated. If you cannot complete this job, call report_schedule_failure with this planId and a reason before replying. A completed check that found bad news or no change is a success. Only end this plan if its user-defined stop condition is met.`,
					timestamp: message.timestamp,
				});
			result.push(message);
		}
		return result;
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
		for (const id of turn.preparing.keys()) this.update(id, { status: pending ? "approval" : "queued" });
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
		turn.message = undefined;
	}

	/** Observe after ordinary notification routing so the last event is still suppressed. */
	record(sessionId: string, event: SessionEvent) {
		const turn = this.turns.get(sessionId);
		if (!turn) return;
		const previous = turn.message;
		// Length can also lead to tool-error results or SDK recovery. Only new input
		// after a tool-free truncation proves another batch has begun.
		if (
			previous &&
			((previous.stopReason === "stop" && event.type === "turn_start") ||
				(previous.stopReason === "length" &&
					event.type === "message_end" &&
					event.message.role === "user")) &&
			!previous.content.some((part) => part.type === "toolCall")
		) {
			const result = resultOf(previous);
			if (result) this.collect(turn, result);
		}
		if (event.type === "turn_end" && event.message.role === "assistant") turn.message = event.message;
		if (event.type === "agent_end") turn.ended = !event.willRetry;
		if ((event.type === "agent_end" || event.type === "compaction_end") && event.willRetry)
			turn.message = undefined;
		if (event.type === "stream_guard_tripped") turn.guardFailed = true;
		if (event.type === "agent_settled") {
			const answer = turn.ended && previous ? resultOf(previous) : undefined;
			const result: Result = turn.guardFailed
				? { status: "failed", summary: scheduleIssue("interrupted") }
				: event.aborted
					? { status: "stopped" }
					: (answer ?? { status: "failed", summary: scheduleIssue("noAnswer") });
			this.collect(turn, result);
			for (const [id, answer] of turn.answered) this.update(id, answer);
			this.turns.delete(sessionId);
		}
	}
}

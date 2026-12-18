import { type ScheduleRun, type SessionEvent, scheduleIssue } from "@percho/shared";
import type { AgentSession, AssistantMessage } from "../pi-backend";
import { scheduledRunId } from "./admission";

type Result = Pick<ScheduleRun, "status" | "summary">;
type ModelMessages = AgentSession["agent"]["state"]["messages"];
export const SCHEDULE_FAILURE_TOOL = "report_schedule_failure";

function withoutFailureTool(messages: ModelMessages): ModelMessages {
	const used = messages.some(
		(message) =>
			(message.role === "toolResult" && message.toolName === SCHEDULE_FAILURE_TOOL) ||
			(message.role === "assistant" &&
				message.content.some((part) => part.type === "toolCall" && part.name === SCHEDULE_FAILURE_TOOL)),
	);
	if (used) {
		// Keep declarations for historical calls, but withdraw the tool from this request.
		return [
			...messages,
			{ role: "system", content: "", toolsRemoved: [{ name: SCHEDULE_FAILURE_TOOL }], timestamp: Date.now() },
		];
	}
	return messages.map((message) => {
		if (message.role !== "system" || !message.toolsAdded?.some(({ name }) => name === SCHEDULE_FAILURE_TOOL))
			return message;
		return {
			...message,
			toolsAdded: message.toolsAdded.filter(({ name }) => name !== SCHEDULE_FAILURE_TOOL),
		};
	});
}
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

interface ScheduledInput {
	planId: string;
	stopCondition?: string;
}

interface ScheduledTurn {
	preparing: Map<string, ScheduledInput>;
	runs: Map<string, ScheduledInput>;
	requestRuns: Set<string>;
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

	prepare(sessionId: string, run: ScheduleRun, stopCondition?: string) {
		let turn = this.turns.get(sessionId);
		if (!turn) {
			turn = {
				preparing: new Map(),
				runs: new Map(),
				requestRuns: new Set(),
				waiting: new Set(),
				failures: new Map(),
				answered: new Map(),
			};
			this.turns.set(sessionId, turn);
		}
		turn.preparing.set(run.id, { planId: run.planId, stopCondition });
		return turn;
	}

	reject(sessionId: string, runId: string) {
		const turn = this.turns.get(sessionId);
		if (!turn) return;
		turn.preparing.delete(runId);
		if (!turn.preparing.size && !turn.runs.size && !turn.answered.size) this.turns.delete(sessionId);
	}

	start(sessionId: string, run: ScheduleRun, stopCondition?: string) {
		const turn = this.prepare(sessionId, run, stopCondition);
		turn.preparing.delete(run.id);
		turn.runs.set(run.id, { planId: run.planId, stopCondition });
	}

	owns(sessionId: string) {
		const turn = this.turns.get(sessionId);
		return Boolean(turn && (turn.runs.size || turn.preparing.size));
	}

	/** Annotate only active scheduled inputs in the model request, never the SDK
	 * transcript or subsequent human questions in the same conversation. */
	requestContext(sessionId: string, messages: ModelMessages) {
		const turn = this.turns.get(sessionId);
		if (!turn) return withoutFailureTool(messages);
		turn.requestRuns.clear();
		const result: ModelMessages = [];
		for (const message of messages) {
			const id = scheduledRunId(message);
			const input = id && (turn.preparing.get(id) ?? turn.runs.get(id));
			if (id && input) {
				turn.requestRuns.add(id);
				const stop = input.stopCondition
					? ` If you verify the user-authorized stop condition ${JSON.stringify(input.stopCondition)}, use schedule action end with this planId.`
					: " No automatic stop is authorized for this run.";
				result.push({
					role: "system",
					content: `Scheduled run for planId ${JSON.stringify(input.planId)}, runId ${JSON.stringify(id)}: the next input is automated. If you cannot complete the required work (for example, a required file is missing), call ${SCHEDULE_FAILURE_TOOL} with these IDs and a reason before your final reply. Text alone does not mark the run failed. A completed check that found bad news or no change is a success.${stop}`,
					timestamp: message.timestamp,
				});
			}
			result.push(message);
		}
		return turn.requestRuns.size ? result : withoutFailureTool(result);
	}

	/** A run must be in the latest request AND admitted to the model, not merely queued. */
	activeRuns(sessionId: string, planId: string): string[] {
		const turn = this.turns.get(sessionId);
		return turn ? [...turn.requestRuns].filter((runId) => turn.runs.get(runId)?.planId === planId) : [];
	}

	fail(sessionId: string, planId: string, reason: string, runId?: string): string {
		const turn = this.turns.get(sessionId);
		const candidates = this.activeRuns(sessionId, planId);
		const selected = runId
			? candidates.find((id) => id === runId)
			: candidates.length === 1
				? candidates[0]
				: undefined;
		if (!turn || !selected || !reason.trim())
			throw new Error("Specify an unambiguous run from this scheduled turn and a reason");
		turn.failures.set(selected, reason.trim().slice(0, 300));
		return selected;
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
		for (const id of turn.runs.keys()) {
			const failure = turn.failures.get(id);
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

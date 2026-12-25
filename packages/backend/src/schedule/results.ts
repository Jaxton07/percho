import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { type ScheduleRun, type SessionEvent, scheduleIssue } from "@percho/shared";
import { scheduledRunId } from "./admission";

type Result = Pick<ScheduleRun, "status" | "summary">;
type ModelMessages = AgentSession["agent"]["state"]["messages"];
export const SCHEDULE_FAILURE_TOOL = "report_schedule_failure";
export const SCHEDULE_SUCCESS_TOOL = "report_schedule_success";
const runTools = [SCHEDULE_FAILURE_TOOL, SCHEDULE_SUCCESS_TOOL];
const checkTools = [SCHEDULE_SUCCESS_TOOL];

export type ScheduledReport = { status: "done" } | { status: "failed"; summary: string };

function hideReportTools(messages: ModelMessages, hidden: readonly string[]): ModelMessages {
	const used = new Set<string>();
	const note = (name: string) => {
		if (hidden.includes(name)) used.add(name);
	};
	for (const message of messages) {
		if (message.role === "toolResult") note(message.toolName);
		if (message.role === "assistant") {
			for (const part of message.content) if (part.type === "toolCall") note(part.name);
		}
	}
	const remove = (name: string) => hidden.includes(name) && !used.has(name);
	const filtered = messages.map((message) => {
		if (message.role !== "system" || !message.toolsAdded?.some(({ name }) => remove(name))) return message;
		return { ...message, toolsAdded: message.toolsAdded.filter(({ name }) => !remove(name)) };
	});
	// Retain declarations needed for replay, but withdraw them from the current request.
	return used.size
		? [
				...filtered,
				{
					role: "system",
					content: "",
					toolsRemoved: [...used].map((name) => ({ name })),
					timestamp: Date.now(),
				},
			]
		: filtered;
}

export function settleScheduledResult(
	result: Result,
	requireResult: boolean,
	report?: ScheduledReport,
): Result {
	if (result.status !== "done") return result;
	if (report?.status === "failed") return report;
	return requireResult && !report ? { ...result, status: "unreported" } : result;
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
	requireResult?: true;
	stopCondition?: string;
}

interface ScheduledTurn {
	preparing: Map<string, ScheduledInput>;
	runs: Map<string, ScheduledInput>;
	requestRuns: Set<string>;
	waiting: Set<string>;
	reports: Map<string, ScheduledReport>;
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
				reports: new Map(),
				answered: new Map(),
			};
			this.turns.set(sessionId, turn);
		}
		turn.preparing.set(run.id, { planId: run.planId, requireResult: run.requireResult, stopCondition });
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
		turn.runs.set(run.id, { planId: run.planId, requireResult: run.requireResult, stopCondition });
	}

	owns(sessionId: string) {
		const turn = this.turns.get(sessionId);
		return Boolean(turn && (turn.runs.size || turn.preparing.size));
	}

	/** Annotate only active scheduled inputs in the model request, never the SDK
	 * transcript or subsequent human questions in the same conversation. */
	requestContext(sessionId: string, messages: ModelMessages) {
		const turn = this.turns.get(sessionId);
		if (!turn) return hideReportTools(messages, runTools);
		turn.requestRuns.clear();
		let check = false;
		const result: ModelMessages = [];
		for (const message of messages) {
			const id = scheduledRunId(message);
			const input = id && (turn.preparing.get(id) ?? turn.runs.get(id));
			if (id && input) {
				turn.requestRuns.add(id);
				check ||= Boolean(input.requireResult);
				const outcome = input.requireResult
					? ` This check requires a recorded result before the final reply. Call ${SCHEDULE_SUCCESS_TOOL} if you completed the required check, even if it found bad news. If required work could not be completed (for example a required file is missing), call ${SCHEDULE_FAILURE_TOOL} instead with the reason. Use the exact IDs above. Reply text alone will show as result not reported. Reporting changes only this run's record, not project files or future triggers.`
					: ` If you cannot complete the required work, call ${SCHEDULE_FAILURE_TOOL} with these IDs and a reason before your final reply. A completed check that found bad news or no change is a success.`;
				const stop = input.stopCondition
					? ` If you verify the user-authorized stop condition ${JSON.stringify(input.stopCondition)}, use schedule action end with this planId.`
					: " No automatic stop is authorized for this run.";
				result.push({
					role: "system",
					content: `Scheduled run for planId ${JSON.stringify(input.planId)}, runId ${JSON.stringify(id)}: the next input is automated.${outcome}${stop}`,
					timestamp: message.timestamp,
				});
			}
			result.push(message);
		}
		return check ? result : hideReportTools(result, turn.requestRuns.size ? checkTools : runTools);
	}

	/** A run must be in the latest request AND admitted to the model, not merely queued. */
	activeRuns(sessionId: string, planId: string): string[] {
		const turn = this.turns.get(sessionId);
		return turn ? [...turn.requestRuns].filter((runId) => turn.runs.get(runId)?.planId === planId) : [];
	}

	report(sessionId: string, planId: string, runId: string | undefined, report: ScheduledReport): string {
		const turn = this.turns.get(sessionId);
		const candidates = this.activeRuns(sessionId, planId);
		const selected = runId
			? candidates.find((id) => id === runId)
			: candidates.length === 1
				? candidates[0]
				: undefined;
		if (!turn || !selected) throw new Error("Specify an unambiguous run from this scheduled turn");
		if (report.status === "done" && !turn.runs.get(selected)?.requireResult)
			throw new Error("This run does not require a completion report");
		if (report.status === "failed" && !report.summary)
			throw new Error("Give a reason for the incomplete check");
		turn.reports.set(selected, report);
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
		for (const [id, input] of turn.runs) {
			turn.answered.set(
				id,
				settleScheduledResult(result, Boolean(input.requireResult), turn.reports.get(id)),
			);
		}
		turn.runs.clear();
		turn.reports.clear();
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

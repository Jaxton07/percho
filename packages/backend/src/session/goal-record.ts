import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { SessionGoal } from "@percho/shared";

export const GOAL_RECORD = "percho.goal";
export const GOAL_CONTINUATION = "percho.goal.continue";
export interface GoalRecord {
	owner: string;
	goal: SessionGoal | null;
	summary?: string;
}

/** The branch owns the history; a fork can read it but cannot acquire execution rights. */
export function readGoalRecord(entry: SessionEntry): GoalRecord | undefined {
	if (entry.type !== "custom" || entry.customType !== GOAL_RECORD) return;
	const data = entry.data as GoalRecord | null;
	if (!data || typeof data.owner !== "string") return;
	const goal = data.goal;
	if (
		goal !== null &&
		(!goal ||
			typeof goal.text !== "string" ||
			typeof goal.id !== "string" ||
			!Number.isFinite(goal.elapsedMs) ||
			!["active", "paused", "blocked", "completed"].includes(goal.status))
	)
		return;
	return data;
}

/** Read only the last record on this branch: a clear, malformed record or foreign owner cannot revive an older goal. */
export function restoredGoalRecord(
	branch: readonly SessionEntry[],
	sessionId: string,
): GoalRecord | undefined {
	const last = branch.findLast((entry) => entry.type === "custom" && entry.customType === GOAL_RECORD);
	const record = last && readGoalRecord(last);
	if (record?.owner !== sessionId) return;
	if (record.goal?.status !== "active") return record;
	// Never charge time after the last durable checkpoint or regain execution by reading history.
	return {
		...record,
		goal: {
			...record.goal,
			status: "paused",
			phase: undefined,
			runningSince: undefined,
			pauseReason: "restart",
		},
	};
}

export function completedGoal(entry: SessionEntry) {
	const goal = readGoalRecord(entry)?.goal;
	return goal?.status === "completed" ? goal : undefined;
}

import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { SessionGoal } from "@percho/shared";

export const GOAL_RECORD = "percho.goal";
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

export function completedGoal(entry: SessionEntry) {
	const goal = readGoalRecord(entry)?.goal;
	return goal?.status === "completed" ? goal : undefined;
}

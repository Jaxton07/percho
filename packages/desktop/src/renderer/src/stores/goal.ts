import { REMOTE_METHOD_UNSUPPORTED, type SessionGoal } from "@percho/shared";
import { create } from "zustand";
import type { MessageKey } from "../i18n";
import { isRemoteWriteUncertain, RemoteOperationBlocked } from "../lib/remote-operation-feedback";
import { useTranscriptStore } from "./transcript";

export interface GoalOperation {
	id: symbol;
	action: "start" | "update" | "pause" | "resume" | "clear";
	state: "pending" | "unknown";
	baselineToken: number;
	previousGoalId?: string;
}

export function awaitingGoalSnapshot(operation: GoalOperation | undefined, token: number): boolean {
	return operation?.state === "unknown" && token <= operation.baselineToken;
}

export interface GoalDraft {
	open: boolean;
	focus?: number;
	creating?: boolean;
	completedSubmissionId?: string;
	edits?: { goalId?: string; text: string };
	operation?: GoalOperation;
	error?: MessageKey;
}

export const useGoalDraftStore = create<{ panels: Record<string, GoalDraft | undefined> }>(() => ({
	panels: {},
}));
const closed: GoalDraft = { open: false };
let focusSequence = 0;

export function goalPanelKey(sessionId: string | undefined, generation?: number): string {
	return sessionId === undefined ? `draft:${generation}` : `session:${sessionId}`;
}

export function goalPanelContentId(sessionId: string): string {
	return `goal-panel-content-${encodeURIComponent(sessionId)}`;
}

export function isCompletedGoalPreview(
	goal: SessionGoal | null | undefined,
	draft: GoalDraft | undefined,
): goal is SessionGoal & { status: "completed"; submissionId: string } {
	return (
		goal?.status === "completed" &&
		goal.submissionId !== undefined &&
		goal.submissionId === draft?.completedSubmissionId
	);
}

export function changeGoalDraft(key: string, change: (draft: GoalDraft) => GoalDraft | undefined): void {
	useGoalDraftStore.setState((state) => {
		const draft = change(state.panels[key] ?? closed);
		if (draft === state.panels[key]) return state;
		const panels = { ...state.panels };
		if (draft) panels[key] = draft;
		else delete panels[key];
		return { panels };
	});
}

function updatePanelOpen(draft: GoalDraft, open: boolean): GoalDraft | undefined {
	if (!open && !draft.edits && !draft.creating && !draft.operation && !draft.error) return undefined;
	return { ...draft, open };
}

export function setGoalPanelOpen(key: string, open: boolean): void {
	changeGoalDraft(key, (draft) => updatePanelOpen(draft, open));
}

/** A message controls only the latest goal, and never opens or focuses a creation draft. */
export function toggleGoalSubmission(sessionId: string, submissionId: string): void {
	const goal = useTranscriptStore.getState().bySession[sessionId]?.goal;
	if (goal?.submissionId !== submissionId) return;
	changeGoalDraft(goalPanelKey(sessionId), (draft) => {
		if (goal.status !== "completed") return updatePanelOpen({ ...draft, focus: undefined }, !draft.open);
		// The preview is independent: closing it restores any unfinished replacement as it was.
		return {
			...draft,
			focus: undefined,
			completedSubmissionId: isCompletedGoalPreview(goal, draft) ? undefined : submissionId,
		};
	});
}

/** Opening (including a bare /goal) is never a goal mutation. */
export function openGoal(sessionId: string | undefined, generation?: number): void {
	const goal = sessionId === undefined ? undefined : useTranscriptStore.getState().bySession[sessionId]?.goal;
	const current = goal && goal.status !== "completed" ? goal : undefined;
	changeGoalDraft(goalPanelKey(sessionId, generation), (draft) => ({
		...draft,
		open: true,
		focus: ++focusSequence,
		creating: !current,
		completedSubmissionId: undefined,
	}));
}

/** The first send (ordinary chat or goal) promotes both drafts together. */
export function moveGoalDraft(generation: number, sessionId: string): void {
	const from = goalPanelKey(undefined, generation);
	const to = goalPanelKey(sessionId);
	useGoalDraftStore.setState(({ panels }) => {
		const draft = panels[from];
		if (!draft) return { panels };
		const next = { ...panels };
		delete next[from];
		next[to] = {
			...draft,
			operation: draft.operation && {
				...draft.operation,
				baselineToken: useTranscriptStore.getState().bySession[sessionId]?.baselineToken ?? 0,
			},
		};
		return { panels: next };
	});
}

/** Settle the same request even when the creation editor moved from a draft to its new session. */
export function finishGoalOperation(id: symbol, result: { ok: true } | { ok: false; error: unknown }): void {
	const match = Object.entries(useGoalDraftStore.getState().panels).find(
		([, draft]) => draft?.operation?.id === id,
	);
	if (!match) return;
	changeGoalDraft(match[0], (draft) => {
		const operation = draft.operation;
		if (!operation || operation.id !== id) return draft;
		if (result.ok) {
			if (operation.action === "clear") return undefined;
			if (operation.action === "pause" || operation.action === "resume")
				return { ...draft, operation: undefined };
			return { ...draft, creating: false, edits: undefined, operation: undefined, error: undefined };
		}
		const { error } = result;
		if (isRemoteWriteUncertain(error))
			return { ...draft, open: true, operation: { ...operation, state: "unknown" } };
		const message = error instanceof Error ? error.message : String(error);
		const failure: MessageKey =
			error instanceof RemoteOperationBlocked
				? error.feedbackKey
				: message.includes(REMOTE_METHOD_UNSUPPORTED)
					? "goal.unsupported"
					: message.includes("GOAL_EXISTS")
						? "goal.exists"
						: "goal.failed";
		return { ...draft, open: true, operation: undefined, error: failure };
	});
}

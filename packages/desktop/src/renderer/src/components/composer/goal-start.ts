import {
	environmentEntityRef,
	LOCAL_ENVIRONMENT,
	REMOTE_METHOD_UNSUPPORTED,
	REMOTE_OUTCOME_UNKNOWN,
} from "@percho/shared";
import { environmentSupports, getExecutionApi } from "../../environment-api";
import { isRetiredRemoteDailyCwd } from "../../lib/daily";
import { isRemoteWriteUncertain, RemoteOperationBlocked } from "../../lib/remote-operation-feedback";
import {
	awaitingGoalSnapshot,
	changeGoalDraft,
	goalPanelKey,
	openGoal,
	useGoalDraftStore,
} from "../../stores/goal";
import { notifyConversationSend } from "../../stores/session-reading-position";
import { useSessionsStore } from "../../stores/sessions";
import { useTranscriptStore } from "../../stores/transcript";
import { ensureComposerSession, isRetiredComposerSession } from "./composer-session";

const goalStartErrors = {
	"goal.unsupported": REMOTE_METHOD_UNSUPPORTED,
	"goal.exists": "GOAL_EXISTS",
	"goal.unknown": REMOTE_OUTCOME_UNKNOWN,
	"goal.attachments": "Goals accept only text",
	"slash.feedback.noSession": "No session to start a goal in",
	"toast.remoteDailyUnavailable": "Retired remote daily session",
} as const;

export class GoalStartError extends Error {
	constructor(readonly key: keyof typeof goalStartErrors) {
		super(goalStartErrors[key]);
	}
}

export function assertGoalSupported(sessionId: string | undefined): void {
	const draft = useSessionsStore.getState().newSessionDraft;
	const environment = sessionId
		? environmentEntityRef(sessionId).environment
		: (draft?.environment ?? LOCAL_ENVIRONMENT);
	if (sessionId ? isRetiredComposerSession(sessionId) : isRetiredRemoteDailyCwd(draft?.cwd))
		throw new GoalStartError("toast.remoteDailyUnavailable");
	if (environment.kind === "ssh" && !environmentSupports(environment, "setSessionGoal"))
		throw new GoalStartError("goal.unsupported");
}

export function openComposerGoal(sessionId: string | undefined): void {
	assertGoalSupported(sessionId);
	openGoal(sessionId, useSessionsStore.getState().newSessionDraft?.generation);
}

/** Explicit submission from the capsule or from /goal with arguments. */
export async function startGoal(
	sessionId: string | undefined,
	text: string,
	source?: "composer",
): Promise<void> {
	if (!text.trim()) return;
	assertGoalSupported(sessionId);
	if (sessionId === undefined && !useSessionsStore.getState().newSessionDraft)
		throw new GoalStartError("slash.feedback.noSession");
	const target = await ensureComposerSession(sessionId);
	if (!target) throw new GoalStartError("slash.feedback.noSession");
	const key = goalPanelKey(target);
	const { goal, baselineToken = 0 } = useTranscriptStore.getState().bySession[target] ?? {};
	const operation = useGoalDraftStore.getState().panels[key]?.operation;
	if (awaitingGoalSnapshot(operation, baselineToken)) throw new GoalStartError("goal.unknown");
	if (goal && goal.status !== "completed") throw new GoalStartError("goal.exists");
	try {
		await getExecutionApi(target).setSessionGoal({
			sessionId: target,
			action: "start",
			text,
			...(source && { source }),
		});
	} catch (error) {
		if (error instanceof Error && error.message.includes(REMOTE_METHOD_UNSUPPORTED))
			throw new GoalStartError("goal.unsupported");
		// Older SSH runtimes support goals but reject the new composer source field before execution.
		if (
			source === "composer" &&
			environmentEntityRef(target).environment.kind === "ssh" &&
			error instanceof Error &&
			error.message.includes("Invalid execution request arguments")
		)
			throw new GoalStartError("goal.unsupported");
		if (isRemoteWriteUncertain(error)) {
			// Typed /goal has no panel request. Give it the same reconnect fence so
			// restoring its composer text cannot submit the same work twice.
			if (operation?.state !== "pending") {
				changeGoalDraft(key, (draft) =>
					draft.operation !== operation
						? draft
						: {
								...draft,
								operation: {
									id: Symbol(),
									action: "start",
									state: "unknown",
									baselineToken,
									previousGoalId: goal?.id,
								},
							},
				);
				throw new GoalStartError("goal.unknown");
			}
			if (error instanceof RemoteOperationBlocked)
				throw new Error(`${REMOTE_OUTCOME_UNKNOWN} ${error.message}`, { cause: error });
		}
		throw error;
	}
	if (useSessionsStore.getState().activeSessionId === target) notifyConversationSend(target);
}

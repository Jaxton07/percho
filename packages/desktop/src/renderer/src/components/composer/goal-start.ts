import {
	environmentEntityRef,
	LOCAL_ENVIRONMENT,
	REMOTE_METHOD_UNSUPPORTED,
	REMOTE_OUTCOME_UNKNOWN,
} from "@percho/shared";
import { environmentSupports, getExecutionApi } from "../../environment-api";
import { isRetiredRemoteDailyCwd } from "../../lib/daily";
import { isRemoteWriteUncertain, RemoteOperationBlocked } from "../../lib/remote-operation-feedback";
import { moveGoalDraft, openGoal } from "../../stores/goal";
import { notifyConversationSend } from "../../stores/session-reading-position";
import { useSessionsStore } from "../../stores/sessions";
import { useTranscriptStore } from "../../stores/transcript";
import { ensureComposerSession, isRetiredComposerSession } from "./composer-session";

const goalStartErrors = {
	"goal.unsupported": REMOTE_METHOD_UNSUPPORTED,
	"goal.exists": "GOAL_EXISTS",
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
	openGoal(sessionId);
}

/** Explicit submission from the capsule or from /goal with arguments. */
export async function startGoal(sessionId: string | undefined, text: string): Promise<void> {
	if (!text.trim()) return;
	assertGoalSupported(sessionId);
	const generation =
		sessionId === undefined ? useSessionsStore.getState().newSessionDraft?.generation : undefined;
	if (sessionId === undefined && generation === undefined)
		throw new GoalStartError("slash.feedback.noSession");
	const target = await ensureComposerSession(sessionId);
	if (!target) throw new GoalStartError("slash.feedback.noSession");
	if (generation !== undefined) moveGoalDraft(generation, target);
	const goal = useTranscriptStore.getState().bySession[target]?.goal;
	if (goal && goal.status !== "completed") throw new GoalStartError("goal.exists");
	try {
		await getExecutionApi(target).setSessionGoal({ sessionId: target, action: "start", text });
	} catch (error) {
		if (error instanceof Error && error.message.includes(REMOTE_METHOD_UNSUPPORTED))
			throw new GoalStartError("goal.unsupported");
		if (error instanceof RemoteOperationBlocked && isRemoteWriteUncertain(error))
			throw new Error(`${REMOTE_OUTCOME_UNKNOWN} ${error.message}`, { cause: error });
		throw error;
	}
	if (useSessionsStore.getState().activeSessionId === target) notifyConversationSend(target);
}

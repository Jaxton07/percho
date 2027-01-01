import type { UserMessage } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent";

interface ScheduledAdmission {
	runId: string;
	text: string;
	prepare: (signal?: AbortSignal) => Promise<void>;
	/** False invalidates this preparation and rechecks the still-unconsumed input. */
	isCurrent?: () => boolean;
	rejected: (error: unknown) => void;
	/** The SDK has committed the user entry to this provider request. */
	started?: (ref: { entryId?: string; messageTimestamp: number }) => void;
}

/** The SDK persists this field with the user message, never as part of its prompt text. */
export function scheduledRunId(message: unknown): string | undefined {
	if (
		message &&
		typeof message === "object" &&
		"role" in message &&
		message.role === "user" &&
		"perchoScheduledRunId" in message &&
		typeof message.perchoScheduledRunId === "string"
	)
		return message.perchoScheduledRunId;
	return undefined;
}

/** Resolves on admission to the SDK's own follow-up queue, not on execution. */
export async function admitScheduled(session: AgentSession, input: ScheduledAdmission): Promise<void> {
	const message: UserMessage & { perchoScheduledRunId: string } = {
		role: "user",
		content: [{ type: "text", text: input.text }],
		timestamp: Date.now(),
		perchoScheduledRunId: input.runId,
	};
	session.enqueuePreparedFollowUp(message, {
		prepare: input.prepare,
		isCurrent: input.isCurrent,
		rejected: input.rejected,
		started: input.started,
	});
}

/** Cancel only this SDK follow-up. A request already handed to the provider is not retractable. */
export function cancelScheduled(session: AgentSession, runId: string): boolean {
	const message = session.agent
		.getQueuedMessages("followUp")
		.find((candidate) => scheduledRunId(candidate) === runId);
	return message !== undefined && session.cancelPreparedFollowUp(message);
}

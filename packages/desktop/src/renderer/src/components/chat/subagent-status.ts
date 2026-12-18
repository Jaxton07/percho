import type { SubagentRunData } from "@percho/shared";

export const SUBAGENT_STATUS_KEYS = {
	running: "message.subagent.running",
	queued: "message.subagent.queued",
	starting: "message.subagent.starting",
	waiting: "message.subagent.waiting",
	retrying: "message.subagent.retrying",
	cancelling: "message.subagent.cancelling",
	interrupted: "message.subagent.interrupted",
	done: "message.subagent.done",
	error: "message.subagent.failed",
	aborted: "message.subagent.aborted",
} as const;

type RowData = Pick<SubagentRunData, "shortId" | "agent" | "title" | "sessionFile"> & {
	status: string;
	key?: string;
};

/** Only these fields affect the built-in row's label, avatar and navigation. */
export function sameSubagentRow(a: RowData, b: RowData): boolean {
	return (
		a.shortId === b.shortId &&
		a.agent === b.agent &&
		a.title === b.title &&
		a.sessionFile === b.sessionFile &&
		a.status === b.status &&
		a.key === b.key
	);
}

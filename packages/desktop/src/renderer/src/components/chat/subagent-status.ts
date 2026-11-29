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

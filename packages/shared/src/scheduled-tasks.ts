import { input } from "./request-validation";
import type { PermissionMode, SessionModelRef } from "./session";

/** Wall time is HH:mm; dates are YYYY-MM-DD; instants are Unix milliseconds. */
export type ScheduleRule =
	| { type: "once"; date: string; time: string }
	| { type: "delay" | "interval"; minutes: number }
	| { type: "daily"; time: string }
	| { type: "weekly"; days: number[]; time: string }
	| { type: "monthly"; monthDay: number; time: string }
	| { type: "cron" | "rrule"; expression: string };

export type ScheduleToolAction = "list" | "get" | "create" | "update" | "pause" | "resume" | "end";
export type ScheduleToolStatus = "read" | "pending_confirmation" | "applied" | "error";

export function scheduleToolAction(args: string | undefined): ScheduleToolAction | undefined {
	if (!args) return;
	try {
		const action: unknown = JSON.parse(args)?.action;
		if (
			action === "list" ||
			action === "get" ||
			action === "create" ||
			action === "update" ||
			action === "pause" ||
			action === "resume" ||
			action === "end"
		)
			return action;
	} catch {
		// While args are still streaming, the action may not be available.
	}
}

export function scheduleToolStatus(details: unknown): ScheduleToolStatus | undefined {
	const status = (details as { status?: unknown } | undefined)?.status;
	if (status === "read" || status === "pending_confirmation" || status === "applied" || status === "error")
		return status;
}

export function scheduleToolOutputStatus(output: string): ScheduleToolStatus | undefined {
	try {
		return scheduleToolStatus(JSON.parse(output));
	} catch {
		// Failed and historical results need not be structured.
	}
}

export interface ScheduleSettings extends SessionModelRef {
	thinkingLevel?: string;
	permission: PermissionMode;
}
export interface ScheduleSession {
	sessionId: string;
	sessionFile: string;
	/** Live projection only. The SDK can request input before a chat is openable. */
	preparingRunId?: string;
}
export interface ScheduleDraft {
	name?: string;
	prompt: string;
	/** The check must explicitly report its result; a reply alone is not completion. */
	requireResult?: boolean;
	/** Explicitly confirmed condition for a scheduled run to end this plan. */
	stopCondition?: string;
	cwd: string;
	timeZone: string;
	rule: ScheduleRule;
	mode: "dedicated" | "fresh" | "wake" | "memory";
	/** Absent for wake: use the original chat's settings. */
	settings?: ScheduleSettings;
	notify: boolean;
}
/** Stable machine-readable diagnostics for history, plan cards and IPC errors.
 * Model answers and provider errors remain ordinary text. */
export const SCHEDULE_ISSUES = [
	"replaced",
	"directoryChanged",
	"directoryMissing",
	"identityChanged",
	"unsupportedLevel",
	"noFuture",
	"interrupted",
	"noAnswer",
	"outputLimit",
	"unverified",
	"heldForReview",
	"alreadyStarted",
	"queueDeleteOnly",
	"offline",
	"lockedTarget",
	"changeConflict",
	"notFound",
	"manualStop",
	"modelUnavailable",
	"unavailable",
	"trustRequired",
	"archived",
	"missing",
	"stopped",
] as const;
export function scheduleIssue(key: (typeof SCHEDULE_ISSUES)[number]) {
	return `SCHEDULE:${key}`;
}

export interface ScheduledPlan extends ScheduleDraft {
	id: string;
	version: number;
	name: string;
	status: "active" | "paused" | "ended" | "deleted";
	/** Lifecycle revision, independent of the configuration version carried by claims. */
	statusRevision?: number;
	problem?: string;
	anchorAt: number;
	nextAt?: number;
	target?: ScheduleSession;
	/** Read-only projection from the chat, never an independent wake configuration. */
	currentSettings?: ScheduleSettings;
}
export type ScheduleRunStatus =
	| "queued"
	| "running"
	| "approval"
	| "done"
	| "unreported"
	| "failed"
	| "missed"
	| "stopped"
	| "unknown";
export interface ScheduleRun {
	id: string;
	planId: string;
	version: number;
	trigger: "scheduled" | "manual";
	/** Claimed with the plan; later edits do not change this run's result contract. */
	requireResult?: true;
	dueAt: number;
	startedAt?: number;
	endedAt?: number;
	status: ScheduleRunStatus;
	/** A failed run awaiting explicit review. */
	needsReview?: true;
	session?: ScheduleSession;
	/** Actual SDK user entry, not the latest turn. */
	entryId?: string;
	messageTimestamp?: number;
	settings?: ScheduleSettings;
	summary?: string;
}
export type ScheduleChange =
	| {
			action: "update";
			patch: Partial<Pick<ScheduleDraft, "name" | "prompt" | "rule" | "timeZone" | "requireResult">>;
	  }
	| { action: "pause" | "resume" | "end" };

const time = input.id;
const changeRule = input.union<ScheduleRule>(
	input.object({ type: input.oneOf("once"), date: input.id, time }),
	input.object({ type: input.oneOf("delay", "interval"), minutes: input.nonNegativeInt }),
	input.object({ type: input.oneOf("daily"), time }),
	input.object({ type: input.oneOf("weekly"), days: input.array(input.nonNegativeInt), time }),
	input.object({ type: input.oneOf("monthly"), monthDay: input.nonNegativeInt, time }),
	input.object({ type: input.oneOf("cron", "rrule"), expression: input.id }),
);
const changeInput = input.union<ScheduleChange>(
	input.object({
		action: input.oneOf("update"),
		patch: input.object({
			name: input.optional(input.text),
			prompt: input.optional(input.id),
			timeZone: input.optional(input.id),
			rule: input.optional(changeRule),
			requireResult: input.optional(input.boolean),
		}),
	}),
	input.object({ action: input.oneOf("pause", "resume", "end") }),
);

/** Check the exact envelope and editable fields; the engine validates schedule semantics on merge. */
export function validateScheduleChange(value: unknown): asserts value is ScheduleChange {
	changeInput.validate(value);
	const intent = value as ScheduleChange;
	if (intent.action === "update") {
		const fields = Object.values(intent.patch);
		if (!fields.length || fields.some((field) => field === undefined))
			throw new Error("A change requires an explicit patch");
	}
}

export interface ScheduleProposal {
	id: string;
	source: ScheduleSession;
	currentSettings?: ScheduleSettings;
	draft: ScheduleDraft;
	change?: { planId: string; before: ScheduledPlan; intent: ScheduleChange; previewNextAt?: number | null };
}
export interface ScheduleSnapshot {
	plans: ScheduledPlan[];
	runs: ScheduleRun[];
	proposals: ScheduleProposal[];
	/** Only present on the command response that consumed this proposal. */
	applied?: { proposalId: string; planId: string };
}
/** Dedicated and per-run chats belong to their task even after deletion. A
 * wake-up always leaves the original chat in its existing project. */
export function scheduledSessionOwners({ plans, runs }: Pick<ScheduleSnapshot, "plans" | "runs">) {
	const owners = new Map<string, ScheduledPlan>();
	const byId = new Map(plans.filter((plan) => plan.mode !== "wake").map((plan) => [plan.id, plan]));
	for (const plan of byId.values()) if (plan.target) owners.set(plan.target.sessionId, plan);
	for (const { session, planId } of runs) {
		const plan = byId.get(planId);
		if (session && plan) owners.set(session.sessionId, plan);
	}
	return owners;
}

export type ScheduleCommand =
	| { action: "save"; draft: ScheduleDraft; planId?: string; proposalId?: string }
	| { action: "reject"; proposalId: string }
	| { action: "confirmChange"; proposalId: string }
	| { action: "reviewFailure"; planId: string; runId: string }
	| { action: "run" | "pause" | "resume" | "end" | "delete"; planId: string };

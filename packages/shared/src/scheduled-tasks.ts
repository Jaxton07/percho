import type { PermissionMode, SessionModelRef } from "./session";

/** Wall time is HH:mm; dates are YYYY-MM-DD; instants are Unix milliseconds. */
export type ScheduleRule =
	| { type: "once"; date: string; time: string }
	| { type: "delay" | "interval"; minutes: number }
	| { type: "daily"; time: string }
	| { type: "weekly"; days: number[]; time: string }
	| { type: "monthly"; monthDay: number; time: string }
	| { type: "cron" | "rrule"; expression: string };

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
	| "failed"
	| "missed"
	| "stopped"
	| "unknown";
export interface ScheduleRun {
	id: string;
	planId: string;
	version: number;
	trigger: "scheduled" | "manual";
	dueAt: number;
	startedAt?: number;
	endedAt?: number;
	status: ScheduleRunStatus;
	session?: ScheduleSession;
	/** Actual SDK user entry, not the latest turn. */
	entryId?: string;
	messageTimestamp?: number;
	settings?: ScheduleSettings;
	summary?: string;
}
export interface ScheduleProposal {
	id: string;
	source: ScheduleSession;
	currentSettings?: ScheduleSettings;
	draft: ScheduleDraft;
}
export interface ScheduleSnapshot {
	plans: ScheduledPlan[];
	runs: ScheduleRun[];
	proposals: ScheduleProposal[];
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
	| { action: "run" | "pause" | "resume" | "end" | "delete"; planId: string };

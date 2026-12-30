import { randomUUID } from "node:crypto";
import { mkdirSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import {
	MEMORY_PLAN_ID,
	previousScheduleTime,
	type ScheduleChange,
	type ScheduleCommand,
	type ScheduleDraft,
	type ScheduledPlan,
	type ScheduleProposal,
	type ScheduleRun,
	type ScheduleSession,
	type ScheduleSettings,
	type ScheduleSnapshot,
	scheduleIssue,
	scheduleTimes,
	validateScheduleChange,
} from "@percho/shared";
import { JsonStore } from "../json-store";
import { createLogger } from "../log";

const log = createLogger("schedule");

export type CaptureScheduleDelivery = (result: {
	planId: string;
	runId: string;
	status: ScheduleRun["status"];
	taskEnabled: () => boolean;
}) => (() => Promise<void>) | undefined;

interface ScheduleEngineOptions {
	dir: string;
	now?: () => number;
	dispatch: (plan: ScheduledPlan, run: ScheduleRun) => Promise<void>;
	validate: (draft: ScheduleDraft, target?: ScheduleSession) => Promise<void>;
	revokePermissions: (files: ReadonlyMap<string, string>) => Promise<void>;
	recover?: (run: ScheduleRun) => Promise<Partial<ScheduleRun> | undefined>;
	changed: () => void;
	finished: (plan: ScheduledPlan, run: ScheduleRun) => void;
	captureDelivery?: CaptureScheduleDelivery;
}

interface DirectoryBinding {
	path: string;
	// Kept on disk for older Percho versions. Only the path participates in validation.
	dev?: string;
	ino?: string;
	birth?: string;
}

type State = Omit<ScheduleSnapshot, "applied"> & {
	schema: 1;
	directories: Record<string, DirectoryBinding>;
	/** A persisted claim not yet handed off; removed before entering the SDK. */
	pending: Record<string, ScheduledPlan>;
};

const emptyState = (): State => ({
	schema: 1,
	plans: [],
	runs: [],
	proposals: [],
	directories: {},
	pending: {},
});
const clockPollMs = 30_000;
const legacyDirectoryPause = scheduleIssue("replaced");
const single = (plan: ScheduledPlan) => plan.rule.type === "once" || plan.rule.type === "delay";
const nextTime = (plan: ScheduledPlan, now: number) =>
	scheduleTimes(plan.rule, plan.timeZone, now, plan.anchorAt)[0];

function afterClaims(state: State, planId: string, from: number): number {
	// The wall clock may rewind while a plan is paused or waiting for approval.
	// Editing or resuming must not make an already-consumed instant eligible again.
	for (const run of state.runs) {
		if (run.planId === planId && run.trigger === "scheduled") from = Math.max(from, run.dueAt);
	}
	return from;
}

function draftTiming(state: State, previous: ScheduledPlan | undefined, draft: ScheduleDraft, now: number) {
	const sameRule = previous && isDeepStrictEqual(previous.rule, draft.rule);
	// Metadata-only edits preserve the interval/delay anchor and next trigger.
	const anchorAt = previous && sameRule ? previous.anchorAt : now;
	const from = previous ? afterClaims(state, previous.id, now) : now;
	const future = scheduleTimes(draft.rule, draft.timeZone, from, anchorAt)[0];
	const status = previous?.status ?? "active";
	const nextAt =
		status !== "active"
			? undefined
			: sameRule && previous?.timeZone === draft.timeZone
				? previous.nextAt
				: future;
	return { anchorAt, status, nextAt };
}

const waiting = (state: State, planId: string) =>
	state.runs.some((run) => run.planId === planId && run.status === "approval");
const paused = (plan: ScheduledPlan, problem?: string) => {
	plan.status = "paused";
	plan.problem = problem;
	plan.nextAt = undefined;
};
const resumed = (plan: ScheduledPlan, nextAt: number | undefined) => {
	plan.status = nextAt === undefined ? "ended" : "active";
	plan.problem = undefined;
	plan.nextAt = nextAt;
};
const terminal = (run: ScheduleRun) => !["queued", "running", "approval"].includes(run.status);
const settled = (status: ScheduleRun["status"] | undefined) =>
	status === "done" || status === "unreported" || status === "failed" || status === "stopped";
const sameSession = (a: ScheduleSession, b: ScheduleSession) =>
	a.sessionId === b.sessionId && a.sessionFile === b.sessionFile;
const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));

function requirePlan(state: State, id: string): ScheduledPlan {
	const plan = state.plans.find((item) => item.id === id);
	if (!plan) throw new Error(scheduleIssue("notFound"));
	return plan;
}

function claim(
	state: State,
	plan: ScheduledPlan,
	trigger: ScheduleRun["trigger"],
	dueAt: number,
): ScheduleRun {
	const run: ScheduleRun = {
		id: randomUUID(),
		planId: plan.id,
		version: plan.version,
		...(plan.requireResult && { requireResult: true }),
		trigger,
		dueAt,
		status: "queued",
	};
	state.runs.push(run);
	state.pending[run.id] = { ...plan };
	return run;
}

function applyRunPatch(
	run: ScheduleRun,
	plan: ScheduledPlan,
	patch: Partial<ScheduleRun>,
	now: number,
): void {
	if (patch.session) {
		if (
			(run.session && !sameSession(run.session, patch.session)) ||
			(plan.target && !sameSession(plan.target, patch.session))
		) {
			throw new Error("Cannot change the scheduled run's session");
		}
		run.session ??= patch.session;
	}
	const awaitingStart =
		run.status === "approval" && run.startedAt === undefined && patch.startedAt === undefined;
	if (patch.status && (patch.status !== "queued" || run.status === "queued" || awaitingStart)) {
		run.status = patch.status;
	}
	run.startedAt ??= patch.startedAt;
	run.entryId ??= patch.entryId;
	run.messageTimestamp ??= patch.messageTimestamp;
	run.settings ??= patch.settings;
	// An SDK session file is only a planned path until its first message.
	// Keep the reference for recovery, but don't lock a plan to an empty chat.
	if (
		plan.mode === "dedicated" &&
		run.session &&
		(run.entryId || run.startedAt !== undefined || run.status === "done")
	)
		plan.target ??= run.session;
	if (patch.summary !== undefined) run.summary = patch.summary;
	if (terminal(run)) {
		run.endedAt = patch.endedAt ?? now;
		if (run.status === "failed" && plan.id !== MEMORY_PLAN_ID && plan.status !== "deleted")
			run.needsReview = true;
	}
}

function resolveDirectory(cwd: string) {
	if (!isAbsolute(cwd)) throw new Error("Select an absolute project directory");
	try {
		const path = realpathSync(cwd);
		const stat = statSync(path, { bigint: true });
		if (stat.isDirectory()) return { path, stat };
	} catch (cause) {
		throw new Error(scheduleIssue("directoryMissing"), { cause });
	}
	throw new Error(scheduleIssue("directoryMissing"));
}

function directoryBinding({ path, stat }: ReturnType<typeof resolveDirectory>): DirectoryBinding {
	return { path, dev: String(stat.dev), ino: String(stat.ino), birth: String(stat.birthtimeNs) };
}

function settingsFields(settings: Partial<ScheduleSettings> | undefined): ScheduleSettings {
	if (
		typeof settings?.provider !== "string" ||
		!settings.provider.trim() ||
		typeof settings.modelId !== "string" ||
		!settings.modelId.trim() ||
		(settings.permission !== "default" && settings.permission !== "fullAccess") ||
		(settings.thinkingLevel !== undefined && typeof settings.thinkingLevel !== "string")
	) {
		throw new Error("Select a model and permission mode");
	}
	const { provider, modelId, thinkingLevel, permission } = settings;
	return { provider, modelId, thinkingLevel, permission };
}

function resultField(requireResult: unknown): Pick<ScheduleDraft, "requireResult"> {
	if (requireResult === undefined) return {};
	if (typeof requireResult !== "boolean") throw new Error("Invalid scheduled result requirement");
	return { requireResult };
}

function draftFields(draft: ScheduleDraft): ScheduleDraft {
	if (!draft || typeof draft.prompt !== "string" || !draft.prompt.trim())
		throw new Error("Task instructions are required");
	if (typeof draft.cwd !== "string" || !isAbsolute(draft.cwd))
		throw new Error("Select an absolute project directory");
	if (!["dedicated", "fresh", "wake"].includes(draft.mode)) throw new Error("Invalid schedule session mode");
	if (typeof draft.timeZone !== "string" || !draft.timeZone || typeof draft.notify !== "boolean") {
		throw new Error("Invalid scheduled task settings");
	}
	const { name, prompt, cwd, timeZone, rule, mode, settings, notify, stopCondition } = draft;
	if (stopCondition !== undefined && (!nonEmpty(stopCondition) || stopCondition.length > 1000))
		throw new Error("Invalid automatic stop condition");
	return {
		name: name?.trim(),
		prompt: prompt.trim(),
		...resultField(draft.requireResult),
		...(stopCondition !== undefined && { stopCondition: stopCondition.trim() }),
		cwd,
		timeZone,
		rule,
		mode,
		notify,
		settings: mode === "wake" ? undefined : settingsFields(settings),
	};
}

const changeStatuses: Record<ScheduleChange["action"], readonly ScheduledPlan["status"][]> = {
	pause: ["active"],
	resume: ["paused"],
	end: ["active", "paused"],
	update: ["active", "paused"],
};

type ScheduleChangeProposal = ScheduleProposal & Required<Pick<ScheduleProposal, "change">>;

export class ScheduleStateConflict extends Error {
	constructor(
		readonly planStatus: ScheduledPlan["status"],
		readonly allowedStatuses: readonly ScheduledPlan["status"][],
	) {
		super("This change is not available in the task's current state");
	}
}

function changeDraft(plan: ScheduledPlan, intent: ScheduleChange): ScheduleDraft {
	const draft = draftFields(intent.action === "update" ? { ...plan, ...intent.patch } : plan);
	if (intent.action === "update") scheduleTimes(draft.rule, draft.timeZone, plan.anchorAt, plan.anchorAt, 0);
	return draft;
}

function reviewNextAt(
	state: State,
	plan: ScheduledPlan,
	intent: ScheduleChange,
	draft: ScheduleDraft,
	now: number,
) {
	if (intent.action === "resume") return nextTime(plan, afterClaims(state, plan.id, now)) ?? null;
	if (intent.action !== "update" || plan.status !== "active") return;
	const ruleChanged = !isDeepStrictEqual(plan.rule, draft.rule);
	if (!ruleChanged && plan.timeZone === draft.timeZone) return;
	// A changed relative rule starts at confirmation. Don't promise an absolute preview for it.
	if (ruleChanged && (draft.rule.type === "delay" || draft.rule.type === "interval")) return;
	return draftTiming(state, plan, draft, now).nextAt ?? null;
}

const comparablePlan = ({
	nextAt: _nextAt,
	target: _target,
	currentSettings: _currentSettings,
	...plan
}: ScheduledPlan) => plan;
function matchesReview(plan: ScheduledPlan, before: ScheduledPlan): boolean {
	return (
		isDeepStrictEqual(comparablePlan(plan), comparablePlan(before)) &&
		((plan.mode === "dedicated" && !before.target) || isDeepStrictEqual(plan.target, before.target))
	);
}

const nonEmpty = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const record = (value: unknown): boolean =>
	value !== null && typeof value === "object" && !Array.isArray(value);
const instant = (value: unknown): value is number =>
	typeof value === "number" && Number.isSafeInteger(value) && Math.abs(value) <= 8.64e15;
const version = (value: number): boolean => Number.isSafeInteger(value) && value > 0;
const sessionRef = (value: ScheduleSession): boolean =>
	!!value &&
	value.preparingRunId === undefined &&
	nonEmpty(value.sessionId) &&
	nonEmpty(value.sessionFile) &&
	isAbsolute(value.sessionFile);

function parseState(raw: string): State {
	const data = JSON.parse(raw) as State;
	const invalid = (where: string): never => {
		throw new Error(`Invalid scheduled task data: ${where}`);
	};
	if (
		data?.schema !== 1 ||
		!Array.isArray(data.plans) ||
		!Array.isArray(data.runs) ||
		!Array.isArray(data.proposals) ||
		!record(data.directories) ||
		!record(data.pending)
	)
		invalid("storage layout");

	const checkPlan = (plan: ScheduledPlan) => {
		if (
			!plan ||
			!nonEmpty(plan.id) ||
			!nonEmpty(plan.name) ||
			!version(plan.version) ||
			(plan.statusRevision !== undefined && !version(plan.statusRevision)) ||
			!instant(plan.anchorAt) ||
			!["active", "paused", "ended", "deleted"].includes(plan.status) ||
			(plan.status === "active" ? !instant(plan.nextAt) : plan.nextAt !== undefined) ||
			(plan.target !== undefined && !sessionRef(plan.target)) ||
			(plan.mode === "wake" && (!plan.target || plan.settings !== undefined)) ||
			(plan.mode === "fresh" && plan.target !== undefined) ||
			(plan.problem !== undefined && typeof plan.problem !== "string")
		)
			invalid("plan");
		if (plan.id === MEMORY_PLAN_ID) {
			if (plan.mode !== "memory" || plan.rule.type !== "daily" || plan.target || plan.settings)
				invalid("memory plan");
		} else draftFields(plan);
		if (plan.nextAt === undefined) {
			scheduleTimes(plan.rule, plan.timeZone, plan.anchorAt, plan.anchorAt, 0);
		} else if (previousScheduleTime(plan.rule, plan.timeZone, plan.nextAt, plan.anchorAt) !== plan.nextAt) {
			invalid("next scheduled slot");
		}
	};
	const plans = new Map<string, ScheduledPlan>();
	for (const plan of data.plans) {
		checkPlan(plan);
		const directory = data.directories[plan.id];
		if (
			plans.has(plan.id) ||
			!Object.hasOwn(data.directories, plan.id) ||
			!nonEmpty(directory?.path) ||
			!isAbsolute(directory.path)
		)
			invalid("plan directory");
		plans.set(plan.id, plan);
	}
	if (Object.keys(data.directories).length !== plans.size) invalid("orphaned directory binding");

	const runs = new Map<string, ScheduleRun>();
	const scheduled = new Map<string, Set<number>>();
	for (const run of data.runs) {
		const plan = run && plans.get(run.planId);
		if (
			!plan ||
			!nonEmpty(run.id) ||
			runs.has(run.id) ||
			!version(run.version) ||
			run.version > plan.version ||
			!["manual", "scheduled"].includes(run.trigger) ||
			!instant(run.dueAt) ||
			![
				"queued",
				"running",
				"approval",
				"done",
				"unreported",
				"failed",
				"missed",
				"stopped",
				"unknown",
			].includes(run.status) ||
			(run.requireResult !== undefined && run.requireResult !== true) ||
			(run.needsReview !== undefined &&
				(run.needsReview !== true || run.status !== "failed" || plan.id === MEMORY_PLAN_ID)) ||
			(run.status === "unreported" && !run.requireResult) ||
			(terminal(run) ? !instant(run.endedAt) : run.endedAt !== undefined) ||
			(run.startedAt !== undefined && !instant(run.startedAt)) ||
			(run.messageTimestamp !== undefined && !instant(run.messageTimestamp)) ||
			(run.session !== undefined && !sessionRef(run.session)) ||
			(run.entryId !== undefined && !nonEmpty(run.entryId)) ||
			(run.summary !== undefined && typeof run.summary !== "string")
		)
			invalid("run");
		if (run.settings !== undefined) settingsFields(run.settings);
		runs.set(run.id, run);
		if (run.trigger === "scheduled") {
			let slots = scheduled.get(run.planId);
			if (!slots) {
				slots = new Set();
				scheduled.set(run.planId, slots);
			}
			if (slots.has(run.dueAt) || (plan?.nextAt !== undefined && run.dueAt >= plan.nextAt))
				invalid("scheduled slot");
			slots.add(run.dueAt);
		}
	}

	for (const [runId, claim] of Object.entries(data.pending)) {
		const run = runs.get(runId);
		const plan = run && plans.get(run.planId);
		if (
			run?.status !== "queued" ||
			!plan ||
			!claim ||
			claim.id !== plan.id ||
			claim.version !== run.version ||
			claim.mode !== plan.mode ||
			Boolean(claim.requireResult) !== Boolean(run.requireResult) ||
			(claim.target !== undefined && (!plan.target || !sameSession(claim.target, plan.target)))
		)
			invalid("orphaned or inconsistent claim");
		checkPlan(claim);
	}

	const proposals = new Set<string>();
	for (const proposal of data.proposals) {
		// A proposal need not be valid for execution yet; the editor can fill missing fields.
		if (
			!proposal ||
			!nonEmpty(proposal.id) ||
			proposals.has(proposal.id) ||
			!sessionRef(proposal.source) ||
			!record(proposal.draft)
		) {
			invalid("proposal");
		}
		if (proposal.change !== undefined) {
			if (
				!record(proposal.change) ||
				Object.keys(proposal.change).some(
					(field) => !["planId", "before", "intent", "previewNextAt"].includes(field),
				)
			)
				invalid("change proposal");
			const { planId, before, intent, previewNextAt } = proposal.change;
			validateScheduleChange(intent);
			checkPlan(before);
			if (
				before.id !== planId ||
				planId === MEMORY_PLAN_ID ||
				!plans.has(planId) ||
				!changeStatuses[intent.action].includes(before.status) ||
				(previewNextAt !== undefined &&
					((intent.action !== "resume" && intent.action !== "update") ||
						(previewNextAt !== null && !instant(previewNextAt)))) ||
				!isDeepStrictEqual(proposal.draft, JSON.parse(JSON.stringify(changeDraft(before, intent))))
			)
				invalid("change proposal");
		}
		proposals.add(proposal.id);
	}
	return data;
}

export class ScheduleEngine {
	private state = emptyState();
	private persisted = emptyState();
	private owner?: DatabaseSync;
	private readonly store: JsonStore<State>;
	private readonly now: () => number;
	private tail: Promise<void> = Promise.resolve();
	private fault?: unknown;
	private closing = false;
	private stopTask?: Promise<void>;
	private sleeping = false;
	private timer?: ReturnType<typeof setTimeout>;
	private readonly deliveries = new Map<string, Promise<void>>();
	private readonly lanes = new Map<string, Promise<void>>();

	constructor(private readonly options: ScheduleEngineOptions) {
		this.now = options.now ?? Date.now;
		this.store = new JsonStore({
			path: join(options.dir, "scheduled-tasks.json"),
			defaultValue: emptyState,
			durable: true,
			mode: 0o600,
			parse: parseState,
		});
	}

	start(): Promise<void> {
		if (this.stopTask) return this.stopTask.then(() => this.start());
		return this.serial(async () => {
			if (this.owner || this.closing) return;
			this.sleeping = false;
			mkdirSync(this.options.dir, { recursive: true });
			const lock = new DatabaseSync(join(this.options.dir, "schedule-owner.sqlite"));
			try {
				// Hold only an OS-backed lock (no schedule data here). No wall-clock expiry:
				// sleep must not revoke ownership, while an exited process cannot retain it.
				lock.exec("BEGIN EXCLUSIVE");
				this.persisted = await this.store.readStrict();
				this.state = structuredClone(this.persisted);
				this.fault = undefined;
				this.owner = lock;
				await this.recover();
				await this.sweep(true);
			} catch (error) {
				this.disarm();
				this.owner = undefined;
				lock.close();
				throw error;
			}
		});
	}

	stop(): Promise<void> {
		if (this.stopTask) return this.stopTask;
		this.closing = true;
		this.disarm();
		this.stopTask = this.drain().finally(() => {
			this.closing = false;
			this.stopTask = undefined;
		});
		return this.stopTask;
	}

	private async drain(): Promise<void> {
		await this.tail;
		await Promise.allSettled(this.deliveries.values());
		await this.serial(async () => {
			this.owner?.close();
			this.owner = undefined;
		});
	}

	plan(id: string): ScheduledPlan {
		return structuredClone(requirePlan(this.state, id));
	}

	snapshot(): ScheduleSnapshot {
		const { plans, runs, proposals } = this.state;
		return structuredClone({ plans, runs, proposals });
	}

	querySnapshot(): Pick<ScheduleSnapshot, "plans" | "runs"> {
		this.requireOwner();
		if (this.closing) throw new Error("Schedule engine is stopping");
		return structuredClone({ plans: this.state.plans, runs: this.state.runs });
	}

	private serial<T>(operation: () => Promise<T>): Promise<T> {
		const result = this.tail.then(operation);
		this.tail = result.then(
			() => {},
			() => {},
		);
		return result;
	}

	private requireOwner(): void {
		if (!this.owner) throw new Error("Schedule engine is not running");
		if (this.fault) throw this.fault;
	}

	private failClosed(error: unknown): void {
		this.fault = error;
		this.disarm();
	}

	private async commit(next: State): Promise<void> {
		try {
			// Track lifecycle changes across every commit, including recovery and natural completion.
			// Do not invalidate claims/settings leases or bump for target binding and slot progression.
			const previous = new Map(this.state.plans.map((plan) => [plan.id, plan]));
			for (const plan of next.plans) {
				const before = previous.get(plan.id);
				if (!before) continue;
				if (before.status !== plan.status || before.problem !== plan.problem)
					plan.statusRevision = (before.statusRevision ?? 0) + 1;
				else if (before.statusRevision !== undefined) plan.statusRevision = before.statusRevision;
			}
			// Compare JSON values, not the transient undefined properties of the working state.
			const persisted = JSON.parse(JSON.stringify(next)) as State;
			await this.store.update((current) => {
				if (!isDeepStrictEqual(current, this.persisted)) {
					throw new Error("Scheduled task data changed outside the scheduler; restart to reload it");
				}
				return persisted;
			});
			this.persisted = persisted;
			this.state = next;
		} catch (error) {
			// A failed fsync after rename can mean the new state was published. Don't
			// overwrite the transaction with older in-memory state or deliver its work.
			this.failClosed(error);
			throw error;
		}
		this.arm();
		try {
			this.options.changed();
		} catch (error) {
			log.warn("Could not publish schedule change", error);
		}
	}

	/** Power-manager events distinguish a true offline lapse from ordinary timer jitter. */
	suspend(): void {
		this.sleeping = true;
		this.disarm();
	}

	resume(): Promise<void> {
		return this.serial(async () => {
			if (!this.owner || this.closing) return;
			this.sleeping = false;
			await this.sweep(true);
		});
	}

	private disarm(): void {
		clearTimeout(this.timer);
		this.timer = undefined;
	}

	private arm(): void {
		this.disarm();
		if (this.sleeping || this.closing || this.fault) return;
		let earliest = Infinity;
		for (const { status, nextAt } of this.state.plans) {
			if (status === "active" && nextAt !== undefined) earliest = Math.min(earliest, nextAt);
		}
		if (earliest === Infinity) return;
		const delay = Math.max(0, Math.min(clockPollMs, earliest - this.now()));
		const deadline = this.now() + delay;
		const timer = setTimeout(() => {
			const recovered = this.now() > deadline + clockPollMs;
			void this.serial(async () => {
				if (this.timer !== timer) return;
				await this.sweep(recovered);
			}).catch((error) => log.error("Could not advance scheduled tasks", error));
		}, delay);
		this.timer = timer;
		timer.unref();
	}

	private async recover(): Promise<void> {
		const next = structuredClone(this.state);
		const now = this.now();
		let changed = false;
		const uncertain = new Set<string>();
		for (const run of next.runs) {
			if (terminal(run) || next.pending[run.id]) continue;
			const plan = requirePlan(next, run.planId);
			const wasWaiting = run.status === "approval";
			try {
				const patch = await this.options.recover?.(structuredClone(run));
				if (run.planId === MEMORY_PLAN_ID && patch?.status === "running") continue;
				if (patch && settled(patch.status)) applyRunPatch(run, plan, patch, now);
			} catch (error) {
				log.warn("Could not verify scheduled run after restart", run.id, error);
			}
			if (!terminal(run)) {
				run.status = "unknown";
				uncertain.add(plan.id);
				run.endedAt = now;
				run.summary = scheduleIssue("unverified");
				if (
					plan.status === "active" ||
					plan.status === "paused" ||
					(plan.status === "ended" && single(plan) && run.trigger === "scheduled")
				) {
					paused(plan, run.summary);
				}
			} else if (wasWaiting) {
				this.skipApprovalBacklog(next, plan, now);
			}
			changed = true;
		}
		// A safe-to-replay claim can still repeat the effects of *another* run
		// whose outcome is unknown. Stop those claims in the same recovery commit.
		for (const run of next.runs) {
			if (!next.pending[run.id] || !uncertain.has(run.planId)) continue;
			delete next.pending[run.id];
			run.status = "stopped";
			run.endedAt = now;
			run.summary = scheduleIssue("heldForReview");
		}
		for (const plan of next.plans) {
			const legacyPause = plan.status === "paused" && plan.problem === legacyDirectoryPause;
			if (plan.status !== "active" && !legacyPause) continue;
			// A manual run can fail while its plan was already paused by the user.
			// Don't turn that ambiguous case into a recurring task on upgrade.
			if (
				legacyPause &&
				next.runs.findLast((run) => run.planId === plan.id && run.summary === legacyDirectoryPause)
					?.trigger === "manual"
			)
				continue;
			try {
				this.assertDirectory(plan);
				await this.options.validate(plan, plan.target);
				this.assertDirectory(plan);
				if (legacyPause) {
					resumed(plan, nextTime(plan, afterClaims(next, plan.id, now)));
					changed = true;
				}
			} catch (error) {
				paused(plan, reason(error));
				changed = true;
			}
		}
		if (changed) await this.commit(next);
	}

	private async sweep(recovered: boolean): Promise<void> {
		this.requireOwner();
		if (this.closing || this.sleeping) return;
		const now = this.now();
		const next = structuredClone(this.state);
		let changed = false;
		for (const plan of next.plans) {
			if (plan.status !== "active" || plan.nextAt === undefined || plan.nextAt > now) continue;
			const firstDue = plan.nextAt;
			if (waiting(next, plan.id)) {
				plan.nextAt = nextTime(plan, now);
				if (plan.nextAt === undefined) plan.status = "ended";
			} else if (single(plan) && recovered && firstDue < now) {
				const run = claim(next, plan, "scheduled", firstDue);
				run.status = "missed";
				run.endedAt = now;
				run.summary = scheduleIssue("offline");
				delete next.pending[run.id];
				plan.nextAt = undefined;
				plan.status = "ended";
			} else {
				const due = previousScheduleTime(plan.rule, plan.timeZone, now, plan.anchorAt);
				claim(next, plan, "scheduled", Math.max(firstDue, due ?? firstDue));
				plan.nextAt = nextTime(plan, now);
				if (plan.nextAt === undefined) plan.status = "ended";
			}
			changed = true;
		}
		if (changed) await this.commit(next);
		else this.arm();
		this.kick();
	}

	assertDirectory(plan: ScheduledPlan): void {
		const { path } = resolveDirectory(plan.cwd);
		if (this.state.directories[plan.id]?.path !== path) throw new Error(scheduleIssue("directoryChanged"));
	}

	private kick(): void {
		if (this.closing || this.sleeping || this.fault) return;
		for (const [runId, plan] of Object.entries(this.state.pending)) {
			if (this.deliveries.has(runId)) continue;
			// A dedicated session needs a single binding; wake-ups for the same chat
			// are accepted in order. Fresh runs don't share an acceptance lane.
			const lane =
				plan.mode === "wake"
					? `wake:${plan.target?.sessionId}`
					: plan.mode === "dedicated"
						? `plan:${plan.id}`
						: runId;
			const operation = (this.lanes.get(lane) ?? Promise.resolve())
				.then(() => this.deliver(runId))
				.catch((error) => {
					// A rejected internal handoff is not a reason to try the same claim again.
					this.failClosed(error);
					log.error("Could not persist scheduled delivery", error);
				})
				.finally(() => {
					this.deliveries.delete(runId);
					if (this.lanes.get(lane) === operation) this.lanes.delete(lane);
					if (this.state.pending[runId] && !this.fault) this.kick();
				});
			this.lanes.set(lane, operation);
			this.deliveries.set(runId, operation);
		}
	}

	private async deliver(runId: string): Promise<void> {
		if (this.closing || this.sleeping) return;
		this.requireOwner();
		const claim = this.state.pending[runId];
		if (!claim) return;
		const plan = structuredClone(claim);
		const current = requirePlan(this.state, plan.id);
		if (plan.mode === "dedicated") plan.target = structuredClone(current.target);
		try {
			this.assertDirectory(plan);
			await this.options.validate(current, plan.target);
			this.assertDirectory(plan);
		} catch (error) {
			if (this.closing || this.sleeping) return;
			await this.pauseForPlan(plan.id, reason(error));
			await this.patchRun(runId, { status: "failed", summary: reason(error) });
			return;
		}
		const handoff = await this.serial(async () => {
			if (this.closing || this.sleeping) return;
			this.requireOwner();
			const next = structuredClone(this.state);
			const run = next.runs.find((item) => item.id === runId);
			if (!next.pending[runId]) return;
			if (run?.status !== "queued") throw new Error("Scheduled handoff has no queued run");
			delete next.pending[runId];
			await this.commit(next);
			if (this.closing || this.sleeping) {
				// No external effects yet. Preserve the claim without treating it as uncertain.
				const pending = structuredClone(this.state);
				pending.pending[runId] = claim;
				await this.commit(pending);
				return;
			}
			// Return the promise in a box so SDK callbacks can use the serial queue while
			// confirming acceptance; the queue is only for scheduler transactions.
			return { accepted: (async () => this.options.dispatch(plan, structuredClone(run)))() };
		});
		if (!handoff) return;
		try {
			await handoff.accepted;
		} catch (error) {
			await this.patchRun(runId, { status: "failed", summary: reason(error) });
		}
	}

	private skipApprovalBacklog(state: State, plan: ScheduledPlan, now: number): void {
		if (plan.status !== "active" || waiting(state, plan.id)) return;
		plan.nextAt = nextTime(plan, afterClaims(state, plan.id, now));
		if (plan.nextAt === undefined) plan.status = "ended";
	}

	patchRun(runId: string, input: Partial<ScheduleRun>): Promise<void> {
		const patch = structuredClone(input);
		// Capture delivery eligibility at live settlement, before waiting for the write queue.
		let deliver: ReturnType<CaptureScheduleDelivery>;
		if (this.options.captureDelivery && patch.status && settled(patch.status)) {
			const current = this.state.runs.find((run) => run.id === runId);
			if (current && !terminal(current)) {
				const { planId } = current;
				try {
					deliver = this.options.captureDelivery({
						planId,
						runId,
						status: patch.status,
						taskEnabled: () => this.state.plans.some((plan) => plan.id === planId && plan.notify),
					});
				} catch (error) {
					log.warn("Could not capture scheduled run delivery", error);
				}
			}
		}
		return this.serial(async () => {
			this.requireOwner();
			const next = structuredClone(this.state);
			const run = next.runs.find((item) => item.id === runId);
			if (!run) throw new Error("Scheduled run not found");
			if (terminal(run)) return;
			const plan = requirePlan(next, run.planId);
			const wasWaiting = run.status === "approval";
			applyRunPatch(run, plan, patch, this.now());
			if (terminal(run)) delete next.pending[runId];
			if (wasWaiting && run.status !== "approval") this.skipApprovalBacklog(next, plan, this.now());
			await this.commit(next);
			if (settled(run.status)) {
				try {
					this.options.finished(structuredClone(plan), structuredClone(run));
				} catch (error) {
					log.warn("Could not publish scheduled run result", error);
				}
				if (deliver) {
					try {
						void deliver().catch((error) => log.warn("Could not deliver scheduled run result", error));
					} catch (error) {
						log.warn("Could not deliver scheduled run result", error);
					}
				}
			}
		});
	}

	/** Clear prior chat grants before publishing a downgrade or detaching the chats.
	 * The two stores cannot commit atomically: interruption must leave the stricter
	 * session control, never a default plan with a surviving durable grant. */
	private async revokeGrants(plan: ScheduledPlan) {
		const files = new Map<string, string>();
		if (plan.target) files.set(plan.target.sessionId, plan.target.sessionFile);
		for (const run of this.state.runs)
			if (run.planId === plan.id && run.session) files.set(run.session.sessionId, run.session.sessionFile);
		if (files.size) await this.options.revokePermissions(files);
	}

	updateSettings(planId: string, input: Partial<ScheduleSettings>): Promise<void> {
		const patch = structuredClone(input);
		return this.serial(async () => {
			this.requireOwner();
			const next = structuredClone(this.state);
			const plan = requirePlan(next, planId);
			if (plan.status === "deleted") throw new Error(scheduleIssue("notFound"));
			if (plan.mode === "wake") throw new Error("A wake-up uses the original chat's settings");
			const current = settingsFields(plan.settings);
			const settings = settingsFields({ ...current, ...patch });
			if (isDeepStrictEqual(current, settings)) return;
			if (current.permission === "fullAccess" && settings.permission === "default")
				await this.revokeGrants(plan);
			plan.settings = settings;
			plan.version++;
			await this.commit(next);
		});
	}

	pauseForSession(sessionId: string, problem: string): Promise<void> {
		return this.serial(async () => {
			this.requireOwner();
			const next = structuredClone(this.state);
			const affected = next.plans.filter(
				(plan) =>
					plan.target?.sessionId === sessionId && (plan.status === "active" || plan.status === "paused"),
			);
			if (!affected.length) return;
			for (const plan of affected) paused(plan, problem);
			await this.commit(next);
		});
	}

	pauseForPlan(planId: string, problem: string): Promise<void> {
		return this.serial(async () => {
			this.requireOwner();
			const next = structuredClone(this.state);
			const plan = requirePlan(next, planId);
			if (plan.status === "deleted" || plan.status === "ended") return;
			paused(plan, problem);
			await this.commit(next);
		});
	}

	private checkProposal(id: string, source: ScheduleSession): void {
		this.requireOwner();
		if (this.closing) throw new Error("Schedule engine is stopping");
		if (!nonEmpty(id) || !sessionRef(source)) throw new Error("A proposal must identify its original chat");
		if (this.state.proposals.some((proposal) => proposal.id === id))
			throw new Error("Schedule proposal already exists");
	}

	propose(input: ScheduleProposal): Promise<void> {
		const { id, source, draft, change } = structuredClone(input);
		return this.serial(async () => {
			this.checkProposal(id, source);
			if (change !== undefined) throw new Error("Use proposeChange to review a task change");
			const next = structuredClone(this.state);
			// Preserve incomplete proposals for the form to fix, but never carry over full access.
			const { name, prompt, cwd, timeZone, rule, mode, settings, notify, stopCondition } = draft;
			if (stopCondition !== undefined && (!nonEmpty(stopCondition) || stopCondition.length > 1000))
				throw new Error("Invalid automatic stop condition");
			next.proposals.push({
				id,
				source: { sessionId: source.sessionId, sessionFile: source.sessionFile },
				draft: {
					name,
					prompt,
					...resultField(draft.requireResult),
					...(stopCondition !== undefined && { stopCondition: stopCondition.trim() }),
					cwd,
					timeZone,
					rule,
					mode,
					notify,
					settings: mode !== "wake" && settings ? { ...settings, permission: "default" } : undefined,
				},
			});
			await this.commit(next);
		});
	}

	proposeChange(input: {
		id: string;
		source: ScheduleSession;
		planId: string;
		intent: ScheduleChange;
	}): Promise<ScheduleChangeProposal> {
		const { id, source, planId, intent } = structuredClone(input);
		return this.serial(async () => {
			this.checkProposal(id, source);
			validateScheduleChange(intent);
			if (planId === MEMORY_PLAN_ID) throw new Error("Built-in memory plan");
			const before = structuredClone(requirePlan(this.state, planId));
			if (before.status === "deleted") throw new Error(scheduleIssue("notFound"));
			const allowedStatuses = changeStatuses[intent.action];
			if (!allowedStatuses.includes(before.status))
				throw new ScheduleStateConflict(before.status, allowedStatuses);
			const draft = changeDraft(before, intent);
			const previewNextAt = reviewNextAt(this.state, before, intent, draft, this.now());
			if (intent.action === "update" && previewNextAt === null) throw new Error(scheduleIssue("noFuture"));
			const proposal: ScheduleChangeProposal = {
				id,
				source: { sessionId: source.sessionId, sessionFile: source.sessionFile },
				draft,
				change: { planId, before, intent, ...(previewNextAt !== undefined && { previewNextAt }) },
			};
			const next = structuredClone(this.state);
			next.proposals.push(proposal);
			await this.commit(next);
			return structuredClone(proposal);
		});
	}

	private async confirmChange(next: State, proposalId: string): Promise<string> {
		const index = next.proposals.findIndex((proposal) => proposal.id === proposalId);
		const change = next.proposals[index]?.change;
		if (!change) throw new Error(scheduleIssue("notFound"));
		const { planId, before, intent, previewNextAt } = change;
		const plan = requirePlan(next, planId);
		if (!matchesReview(plan, before)) throw new Error(scheduleIssue("changeConflict"));
		const draft = changeDraft(plan, intent);
		const now = this.now();
		if (previewNextAt !== undefined && reviewNextAt(next, plan, intent, draft, now) !== previewNextAt)
			throw new Error(scheduleIssue("changeConflict"));
		if (intent.action === "update") {
			// A reviewed edit cannot silently change the bound path, even before the first dedicated run.
			this.assertDirectory(plan);
			await this.save(next, { action: "save", planId, draft }, now);
		} else {
			await this.transition(next, plan, intent.action, false, now);
		}
		if (previewNextAt != null && previewNextAt <= this.now())
			throw new Error(scheduleIssue("changeConflict"));
		next.proposals.splice(index, 1);
		return planId;
	}

	private async save(
		next: State,
		command: Extract<ScheduleCommand, { action: "save" }>,
		now = this.now(),
	): Promise<string> {
		if (command.planId && command.proposalId) throw new Error("A proposal cannot overwrite an existing task");
		const previous = command.planId ? requirePlan(next, command.planId) : undefined;
		const proposal = command.proposalId
			? next.proposals.find((item) => item.id === command.proposalId)
			: undefined;
		if (command.proposalId && !proposal) throw new Error(scheduleIssue("notFound"));
		if (proposal?.change) throw new Error("A change proposal requires explicit confirmation");
		// Only the reviewed proposal can grant auto-stop; ordinary save payloads cannot grant or alter it.
		const draft = draftFields({
			...command.draft,
			requireResult: proposal?.draft.requireResult ?? command.draft.requireResult ?? previous?.requireResult,
			stopCondition: proposal?.draft.stopCondition ?? previous?.stopCondition,
		});
		const target = previous?.target ?? (draft.mode === "wake" ? proposal?.source : undefined);
		if (previous?.status === "deleted") throw new Error(scheduleIssue("notFound"));
		const { path } = resolveDirectory(draft.cwd);
		const activeRun = previous && next.runs.some((run) => run.planId === previous.id && !terminal(run));
		if (previous?.target || activeRun) {
			if (previous.mode !== draft.mode || next.directories[previous.id]?.path !== path) {
				throw new Error(scheduleIssue("lockedTarget"));
			}
		}
		if (draft.mode === "wake") {
			if (!target || (previous && previous.mode !== "wake"))
				throw new Error("Only the original chat may propose a wake-up");
			if (proposal && resolveDirectory(proposal.draft.cwd).path !== path) {
				throw new Error("A wake-up must use the original chat's project directory");
			}
		}
		const { anchorAt, status, nextAt } = draftTiming(next, previous, draft, now);
		if (status === "active" && nextAt === undefined) throw new Error(scheduleIssue("noFuture"));
		await this.options.validate(draft, target);
		const directory = resolveDirectory(draft.cwd);
		if (directory.path !== path) throw new Error(scheduleIssue("directoryChanged"));
		const id = previous?.id ?? randomUUID();
		const plan: ScheduledPlan = {
			...draft,
			id,
			version: (previous?.version ?? 0) + 1,
			name: draft.name || (draft.prompt.slice(0, 72).split("\n", 1)[0] ?? draft.prompt).trimEnd(),
			status,
			anchorAt,
			nextAt,
			target,
			problem: previous?.problem,
		};
		if (previous?.settings?.permission === "fullAccess" && plan.settings?.permission === "default")
			await this.revokeGrants(previous);
		if (previous) next.plans[next.plans.indexOf(previous)] = plan;
		else next.plans.push(plan);
		next.directories[id] = directoryBinding(directory);
		if (proposal) next.proposals.splice(next.proposals.indexOf(proposal), 1);
		return id;
	}

	syncMemory(directory: string, enabled: boolean, time?: string) {
		return this.serial(async () => {
			this.requireOwner();
			const next = structuredClone(this.state);
			let plan = next.plans.find((p) => p.id === MEMORY_PLAN_ID);
			if (!enabled) {
				if (plan?.status !== "active") return;
				paused(plan, "Memory disabled");
			} else {
				const now = this.now();
				if (!plan) {
					plan = {
						id: MEMORY_PLAN_ID,
						mode: "memory",
						name: "Daily memory review",
						prompt: "",
						rule: { type: "daily", time: "11:30" },
						timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
						cwd: directory,
						status: "active",
						notify: false,
						version: 1,
						anchorAt: now,
					};
					next.plans.push(plan);
					next.directories[plan.id] = directoryBinding(resolveDirectory(directory));
				} else if (!time && plan.problem !== "Memory disabled") return;
				if (time) {
					if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new Error("Invalid daily time");
					plan.rule = { type: "daily", time };
					plan.version++;
				}
				if (plan.problem === "Memory disabled") {
					plan.problem = undefined;
					plan.status = "active";
				}
				if (plan.status === "active") plan.nextAt = nextTime(plan, afterClaims(next, plan.id, now));
			}
			await this.commit(next);
		});
	}
	private async transition(
		next: State,
		plan: ScheduledPlan,
		action: "pause" | "resume" | "end" | "delete",
		fromEditor = false,
		now = this.now(),
	): Promise<boolean> {
		if (plan.status === "deleted") throw new Error(scheduleIssue("notFound"));
		switch (action) {
			case "pause":
				if (plan.status !== "active") return false;
				paused(plan);
				break;
			case "resume": {
				if (plan.status !== "paused") return false;
				try {
					this.assertDirectory(plan);
					await this.options.validate(plan, plan.target);
					this.assertDirectory(plan);
				} catch (error) {
					if (fromEditor) {
						plan.problem = reason(error);
						await this.commit(next);
					}
					throw error;
				}
				const nextAt = nextTime(plan, afterClaims(next, plan.id, now));
				if (!fromEditor && nextAt === undefined) throw new Error(scheduleIssue("noFuture"));
				resumed(plan, nextAt);
				break;
			}
			case "end":
			case "delete":
				// Reconcile interrupted downgrades from earlier versions before ownership ends.
				if (action === "delete" && plan.settings?.permission === "default") await this.revokeGrants(plan);
				plan.status = action === "end" ? "ended" : "deleted";
				plan.nextAt = undefined;
				plan.problem = undefined;
				break;
		}
		return true;
	}

	/** The tool supplies IDs from the current SDK request, never from model parameters. */
	async endAuthorizedRun(planId: string, requestRunIds: readonly string[]): Promise<ScheduledPlan> {
		return this.serial(async () => {
			this.requireOwner();
			if (this.closing) throw new Error("Schedule engine is stopping");
			const next = structuredClone(this.state);
			const plan = requirePlan(next, planId);
			const authorized =
				!!plan.stopCondition &&
				next.runs.some(
					(run) =>
						requestRunIds.includes(run.id) &&
						run.planId === plan.id &&
						run.version === plan.version &&
						!terminal(run),
				);
			if (!authorized || plan.status === "deleted")
				throw new Error("This run has no current authorization to end the plan");
			const allowedStatuses: readonly ScheduledPlan["status"][] = ["active"];
			if (!allowedStatuses.includes(plan.status))
				throw new ScheduleStateConflict(plan.status, allowedStatuses);
			await this.transition(next, plan, "end");
			await this.commit(next);
			return structuredClone(plan);
		});
	}

	async command(input: ScheduleCommand): Promise<ScheduleSnapshot> {
		if (
			"planId" in input &&
			input.planId === MEMORY_PLAN_ID &&
			!["pause", "resume", "run"].includes(input.action)
		)
			throw new Error("Built-in memory plan");
		const command = structuredClone(input);
		const result = await this.serial(async () => {
			this.requireOwner();
			if (this.closing) throw new Error("Schedule engine is stopping");
			if (command.action === "run") {
				const next = structuredClone(this.state);
				const plan = requirePlan(next, command.planId);
				if (plan.status === "deleted") throw new Error(scheduleIssue("notFound"));
				const { id } = claim(next, plan, "manual", this.now());
				await this.commit(next);
				this.kick();
				return { runId: id };
			}
			const next = structuredClone(this.state);
			let applied: ScheduleSnapshot["applied"];
			if (command.action === "reviewFailure") {
				const run = next.runs.find((item) => item.id === command.runId && item.planId === command.planId);
				if (run?.status !== "failed" || !run.needsReview) return {};
				delete run.needsReview;
			} else if (command.action === "save") {
				const planId = await this.save(next, command);
				if (command.proposalId) applied = { proposalId: command.proposalId, planId };
			} else if (command.action === "confirmChange") {
				const planId = await this.confirmChange(next, command.proposalId);
				applied = { proposalId: command.proposalId, planId };
			} else if (command.action === "reject") {
				next.proposals = next.proposals.filter((proposal) => proposal.id !== command.proposalId);
			} else if (!(await this.transition(next, requirePlan(next, command.planId), command.action, true))) {
				return {};
			}
			await this.commit(next);
			return { applied };
		});
		if (result.runId) {
			await this.deliveries.get(result.runId);
			if (this.fault) throw this.fault;
		}
		const snapshot = this.snapshot();
		return result.applied ? { ...snapshot, applied: result.applied } : snapshot;
	}
}

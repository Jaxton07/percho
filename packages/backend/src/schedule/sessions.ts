import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type {
	CreateSessionOptions,
	ScheduleCommand,
	ScheduleDraft,
	ScheduledPlan,
	ScheduleRun,
	ScheduleSession,
	ScheduleSettings,
	ScheduleSnapshot,
	SessionMeta,
	ThinkingLevel,
} from "@percho/shared";
import { scheduledSessionOwners, scheduleIssue } from "@percho/shared";
import { createLogger } from "../log";
import type { SessionRegistry, WritableRegisteredSession } from "../session/registry";
import { readSessionIdentitySync } from "../session/session-header";
import { admitScheduled } from "./admission";
import { ScheduleEngine } from "./engine";
import { ScheduledTurns } from "./results";

const log = createLogger("scheduled-sessions");
interface Host {
	dir: string;
	registry: SessionRegistry;
	writable(id: string): WritableRegisteredSession;
	model(settings?: ScheduleSettings): Promise<NonNullable<WritableRegisteredSession["session"]["model"]>>;
	recover(run: ScheduleRun): Promise<Partial<ScheduleRun> | undefined>;
	checkProject(cwd: string): void;
	stopped(id: string): boolean;
	revokePermissions(files: ReadonlyMap<string, string>): Promise<void>;
	checkTarget(target: ScheduleSession): Promise<void>;
	setPermission(
		entry: WritableRegisteredSession,
		mode: ScheduleSettings["permission"],
		current: () => boolean,
	): Promise<void>;
	readSettings(target: ScheduleSession): Promise<ScheduleSettings | undefined>;
	create(options: CreateSessionOptions): Promise<SessionMeta>;
	open(target: ScheduleSession, cwd: string): Promise<SessionMeta>;
	release(entry: WritableRegisteredSession): void;
	changed(): void;
	finished(plan: ScheduledPlan, run: ScheduleRun): void;
}

function settingsOf(entry: WritableRegisteredSession): ScheduleSettings | undefined {
	const { model, thinkingLevel } = entry.session;
	if (!model || entry.modelFallbackMessage) return;
	return { provider: model.provider, modelId: model.id, thinkingLevel, permission: entry.modeRef.current };
}
const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** All execution goes through ordinary SDK sessions. The scheduler owns the plan;
 * only the SDK knows when a queued message actually enters a provider request. */
export class ScheduledSessions {
	readonly engine: ScheduleEngine;
	readonly turns = new ScheduledTurns((id, patch) => this.record(id, patch));
	private owners = new Map<string, ScheduledPlan>();
	private readonly edits = new Map<string, Promise<unknown>>();
	private readonly coldSettings = new Map<string, Promise<ScheduleSettings | undefined>>();

	constructor(private readonly host: Host) {
		this.engine = new ScheduleEngine({
			dir: host.dir,
			dispatch: (plan, run) => this.dispatch(plan, run),
			validate: (draft, target) => this.validate(draft, target),
			changed: () => {
				this.indexSessions();
				host.changed();
			},
			finished: host.finished,
			recover: host.recover,
		});
	}

	async start() {
		await this.engine.start();
		this.indexSessions();
	}

	private indexSessions() {
		this.owners = scheduledSessionOwners(this.engine.snapshot());
	}

	ownsSettings(id: string) {
		const plan = this.owners.get(id);
		return Boolean(plan?.settings && plan.status !== "deleted");
	}

	/** Also fence grants while a cold session is still loading its extensions. */
	blockStoredGrant(id: string) {
		const owner = this.owners.get(id);
		return (
			owner &&
			owner.status !== "deleted" &&
			(owner.settings?.permission !== "fullAccess" || this.edits.has(owner.id))
		);
	}

	private async current(target?: ScheduleSession) {
		if (!target) return;
		const entry = this.host.registry.get(target.sessionId);
		if (entry) return entry.readOnly ? undefined : settingsOf(entry);
		// Several alarms can reference the same unloaded chat. Read its actual SDK
		// projection once, never opening a session or running project extensions.
		const cached = this.coldSettings.get(target.sessionFile);
		if (cached) return cached;
		const read = this.host.readSettings(target).catch(() => {
			this.coldSettings.delete(target.sessionFile);
			return undefined;
		});
		this.coldSettings.set(target.sessionFile, read);
		return read;
	}

	async snapshot(): Promise<ScheduleSnapshot> {
		const snapshot = this.engine.snapshot();
		for (const plan of snapshot.plans) {
			if (plan.mode === "wake") plan.currentSettings = await this.current(plan.target);
		}
		for (const proposal of snapshot.proposals) {
			if (proposal.draft.mode === "wake") proposal.currentSettings = await this.current(proposal.source);
		}
		return snapshot;
	}

	async command(command: ScheduleCommand): Promise<ScheduleSnapshot> {
		const result = this.engine.command(command);
		if (command.action === "save" && command.planId)
			await this.edit(command.planId, result, command.draft.settings?.permission);
		else await result;
		return this.snapshot();
	}

	private async validate(draft: ScheduleDraft, target?: ScheduleSession) {
		this.host.checkProject(draft.cwd);
		if (target) {
			await this.host.checkTarget(target);
			const identity = readSessionIdentitySync(target.sessionFile);
			if (identity.sessionId !== target.sessionId || resolve(identity.cwd) !== resolve(draft.cwd))
				throw new Error(scheduleIssue("identityChanged"));
		}
		if (draft.mode !== "wake") await this.host.model(draft.settings);
		else await this.host.model(await this.current(target));
	}

	// A chat is never restored or created for a settings change. An old result opened
	// later takes its current values from the same owner before it can accept input.
	async syncOpened(entry: WritableRegisteredSession) {
		if (entry.session.sessionFile) this.coldSettings.delete(entry.session.sessionFile);
		const plan = this.owners.get(entry.session.sessionId);
		if (plan?.settings && plan.status !== "deleted") {
			try {
				await this.apply(entry);
			} catch (error) {
				entry.modeRef.current = "default";
				entry.modelFallbackMessage = reason(error);
				await this.engine.pauseForPlan(plan.id, reason(error));
			}
		}
	}

	/** One authority for editor and composer changes. A downgrade fences all live
	 * copies immediately; upgrades wait for both task and session persistence. */
	private async edit(planId: string, write: Promise<unknown>, permission?: ScheduleSettings["permission"]) {
		const downgrade =
			permission === "default" &&
			(this.edits.has(planId) ||
				[...this.owners.values()].some((p) => p.id === planId && p.settings?.permission === "fullAccess"));
		if (downgrade) {
			write = write.then(async () => {
				// A later plan deletion detaches its old results from shared settings. Do
				// not let an unloaded chat fall back to a superseded durable grant.
				const files = new Map<string, string>();
				for (const run of this.engine.snapshot().runs)
					if (run.planId === planId && run.session) files.set(run.session.sessionId, run.session.sessionFile);
				await this.host.revokePermissions(files);
			});
		}
		this.edits.set(planId, write);
		const associated = () =>
			this.host.registry
				.list()
				.filter(
					(entry): entry is WritableRegisteredSession =>
						!entry.readOnly && this.owners.get(entry.session.sessionId)?.id === planId,
				);
		if (permission === "default") for (const entry of associated()) entry.modeRef.current = "default";
		try {
			await write;
		} finally {
			if (this.edits.get(planId) === write) this.edits.delete(planId);
		}
		await Promise.all(associated().map((entry) => this.syncOpened(entry)));
	}

	async settingsChanged(entry: WritableRegisteredSession, change: Partial<ScheduleSettings>) {
		if (entry.session.sessionFile) this.coldSettings.delete(entry.session.sessionFile);
		const plan = this.owners.get(entry.session.sessionId);
		if (plan?.settings && plan.status !== "deleted") {
			await this.edit(plan.id, this.engine.updateSettings(plan.id, change), change.permission);
		} else if (
			this.engine
				.snapshot()
				.plans.some((p) => p.mode === "wake" && p.target?.sessionId === entry.session.sessionId)
		) {
			this.host.changed();
		}
	}

	private async apply(entry: WritableRegisteredSession) {
		const { session } = entry;
		const id = session.sessionId;
		// An edit can win while provider auth or a model selection hook is pending.
		// Do not restore a stale grant; repeat only with the latest committed revision.
		for (;;) {
			if (this.host.writable(id) !== entry) throw new Error(scheduleIssue("unavailable"));
			const plan = this.owners.get(id);
			if (!plan?.settings) throw new Error(scheduleIssue("notFound"));
			const pending = this.edits.get(plan.id);
			if (pending) {
				await pending;
				continue;
			}
			const current = () =>
				!this.edits.has(plan.id) &&
				this.owners.get(id)?.version === plan.version &&
				this.host.writable(id) === entry;
			const { settings } = plan;
			const model = await this.host.model(settings);
			if (!current()) continue;
			if (session.model?.provider !== model.provider || session.model.id !== model.id) {
				await session.setModel(model);
				if (!current()) continue;
			}
			entry.modelFallbackMessage = undefined;
			// Match SDK new-chat resolution; setThinkingLevel clamps to model capabilities.
			const level =
				settings.thinkingLevel ??
				session.settingsManager.getModelThinkingLevel(model.provider, model.id) ??
				session.settingsManager.getDefaultThinkingLevel() ??
				"medium";
			if (session.thinkingLevel !== level) session.setThinkingLevel(level as ThinkingLevel);
			await this.host.setPermission(entry, settings.permission, current);
			if (current()) return plan.version;
		}
	}

	private record(runId: string, patch: Partial<ScheduleRun>) {
		void this.engine
			.patchRun(runId, patch)
			.catch((error) => log.error("Could not persist scheduled result", error));
	}

	private async dispatch(plan: ScheduledPlan, run: ScheduleRun) {
		let cold = false;
		let entry: WritableRegisteredSession | undefined;
		try {
			const current = this.engine.plan(plan.id);
			// The engine validates before handoff. Recheck after the durable write,
			// but don't repeat asynchronous model and transcript reads here.
			this.engine.assertDirectory(plan);
			this.host.checkProject(plan.cwd);
			cold = !plan.target || !this.host.registry.has(plan.target.sessionId);
			const meta = plan.target
				? await this.host.open(plan.target, plan.cwd)
				: await this.host.create({
						cwd: plan.cwd,
						provider: current.settings?.provider,
						modelId: current.settings?.modelId,
						thinkingLevel: current.settings?.thinkingLevel,
					});
			const { sessionId, sessionFile } = meta;
			entry = this.host.writable(sessionId);
			if (
				!sessionFile ||
				(plan.target && (sessionId !== plan.target.sessionId || sessionFile !== plan.target.sessionFile)) ||
				resolve(entry.cwd) !== resolve(plan.cwd)
			)
				throw new Error(scheduleIssue("identityChanged"));
			// Give newly created results a searchable name, never rename an existing chat.
			if (!plan.target) entry.session.setSessionName(plan.name);
			const target = { sessionId, sessionFile };
			await this.engine.patchRun(run.id, { session: target });
			// A cold SDK session has lost its in-memory abort fence. The host's
			// durable stop decision still applies, until a human message resumes it.
			if (this.host.stopped(sessionId)) {
				await this.engine.patchRun(run.id, { status: "stopped", summary: scheduleIssue("manualStop") });
				return;
			}
			let actual: ScheduleSettings | undefined;
			let appliedVersion: number | undefined;
			const owner = entry;
			await admitScheduled(entry.session, {
				runId: run.id,
				text: plan.prompt,
				prepare: async (signal) => {
					signal?.throwIfAborted();
					try {
						this.engine.assertDirectory(plan);
						this.host.checkProject(plan.cwd);
						if (this.host.writable(sessionId) !== owner) throw new Error(scheduleIssue("unavailable"));
						if (plan.target || existsSync(sessionFile)) await this.host.checkTarget(target);
						if (plan.mode === "wake") {
							await this.host.model(settingsOf(owner));
						} else {
							appliedVersion = await this.apply(owner);
						}
						signal?.throwIfAborted();
						this.engine.assertDirectory(plan);
						this.host.checkProject(plan.cwd);
						if (this.host.writable(sessionId) !== owner || !owner.session.settingsManager.isProjectTrusted())
							throw new Error(scheduleIssue("trustRequired"));
						actual = settingsOf(owner);
						this.turns.prepare(sessionId, run.id);
					} catch (error) {
						if (!signal?.aborted) await this.engine.pauseForPlan(plan.id, reason(error));
						throw error;
					}
				},
				isCurrent: () => {
					// The SDK can spend time on compaction or an extension dialog between
					// preparation and commit. Invalidate the lease rather than send stale input.
					try {
						this.engine.assertDirectory(plan);
						this.host.checkProject(plan.cwd);
						if (this.host.writable(sessionId) !== owner || !owner.session.settingsManager.isProjectTrusted())
							return false;
					} catch {
						return false;
					}
					const now = settingsOf(owner);
					return (
						!!actual &&
						!!now &&
						now.provider === actual.provider &&
						now.modelId === actual.modelId &&
						now.permission === actual.permission &&
						now.thinkingLevel === actual.thinkingLevel &&
						(plan.mode === "wake" ||
							(!this.edits.has(plan.id) && this.owners.get(sessionId)?.version === appliedVersion))
					);
				},
				started: (ref) => {
					this.turns.start(sessionId, run);
					this.record(run.id, { ...ref, status: "running", startedAt: Date.now(), settings: actual });
				},
				rejected: (error) => {
					this.turns.reject(sessionId, run.id);
					const cancelled = error instanceof Error && error.name === "AbortError";
					this.record(run.id, {
						status: cancelled ? "stopped" : "failed",
						summary: cancelled ? scheduleIssue("stopped") : reason(error),
					});
				},
			});
		} catch (error) {
			// Admission itself can fail transiently. Only a broken prerequisite
			// warrants blocking subsequent triggers.
			try {
				this.engine.assertDirectory(plan);
				await this.validate(this.engine.plan(plan.id), plan.target);
			} catch (problem) {
				await this.engine.pauseForPlan(plan.id, reason(problem));
			}
			throw error;
		} finally {
			if (cold && entry) this.host.release(entry);
		}
	}
}

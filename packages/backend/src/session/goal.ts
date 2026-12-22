import { randomUUID } from "node:crypto";
import type {
	AgentBeforeSettleEvent,
	AgentSession,
	AgentSessionEvent,
	BoundaryResult,
	ContextEvent,
	ExtensionAPI,
	InlineExtension,
	PromptOptions,
} from "@earendil-works/pi-coding-agent";
import {
	goalElapsedMs,
	type SessionGoal,
	type SessionGoalInput,
	SUBAGENT_REPORT_CUSTOM_TYPE,
} from "@percho/shared";
import { createLogger } from "../log";
import { scheduledRunId } from "../schedule/admission";
import { reviewGoal, summarizeGoal } from "./goal-model";
import { type GoalRecord, GOAL_RECORD as RECORD, readGoalRecord } from "./goal-record";

const log = createLogger("goal");
const CONTINUE = "percho.goal.continue";
const LIMIT = 50;
type PendingInput = Parameters<NonNullable<PromptOptions["onPendingInput"]>>[0];

export function goalExtension(get: () => SessionGoals | undefined): InlineExtension {
	return {
		name: "session-goal",
		factory(pi) {
			pi.on("session_start", () => get()?.bind(pi));
			// Registered after subagent reports: they have first refusal on the boundary.
			pi.on("agent_before_settle", (event) => get()?.review(event));
		},
	};
}

/** One controller per registered main session. Never infer a goal from message text. */
export class SessionGoals {
	private goal: SessionGoal | null = null;
	private summary?: string;
	private changing = false;
	private api?: Pick<ExtensionAPI, "appendEntry" | "appendUsage">;
	private command?: PendingInput;
	private autoRuns = 0;
	private continuation?: { id: string; reason: string };
	private stopGeneration = 0;
	private run?: { onSettled?: () => void };
	private storageFailed = false;
	private inWork = false;
	private pendingInteraction?: "approval" | "question";
	private awaitingInput = false;
	private readonly userInputs = new Set<number>();
	private summaryRequest?: AbortController;
	private summaryReady?: Promise<void>;
	private reviewRequest?: AbortController;

	constructor(
		private readonly session: AgentSession,
		private readonly publish: (goal: SessionGoal | null) => void,
		private readonly pendingReports: () => boolean,
	) {}

	bind(api: ExtensionAPI) {
		if (!this.api) this.restore();
		this.api = api;
	}

	/** Opening or recalling a branch installs a full baseline, never a live completion event. */
	restore() {
		const { sessionManager, sessionId } = this.session;
		const last = sessionManager
			.getBranch()
			.findLast((entry) => entry.type === "custom" && entry.customType === RECORD);
		const saved = last && readGoalRecord(last);
		const own = saved?.owner === sessionId ? saved : undefined;
		this.goal = own?.goal ?? null;
		this.summary = own?.summary;
		if (this.goal?.status === "active") {
			// Never charge downtime, or acquire authority by reading an old branch.
			this.goal = {
				...this.goal,
				phase: undefined,
				runningSince: undefined,
				status: "paused",
				pauseReason: "restart",
			};
		}
	}

	interaction(approval: boolean, question: boolean) {
		// A user can start or replace a goal while the current run is already waiting.
		this.pendingInteraction = approval ? "approval" : question ? "question" : undefined;
		if (!this.active) return;
		if (this.pendingInteraction) this.phase(this.pendingInteraction);
		else if (this.goal?.phase === "approval" || this.goal?.phase === "question") this.phase("working");
	}

	get current() {
		return this.goal;
	}
	get active() {
		return this.goal?.status === "active";
	}

	private save(goal: SessionGoal | null): boolean {
		const data: GoalRecord = { owner: this.session.sessionId, goal, summary: this.summary };
		if (!this.api) throw new Error("Goal session is not bound");
		try {
			if (this.storageFailed) throw new Error("Goal history is uncertain");
			this.api.appendEntry(RECORD, data);
		} catch (error) {
			// A failed append may already be on disk. Do not append a contradictory
			// outcome or resume until reopening the session reads its actual branch.
			this.storageFailed = true;
			this.cancel();
			const previous = this.goal;
			if (previous && previous.status !== "completed") {
				this.goal = {
					id: previous.id,
					text: previous.text,
					status: "paused",
					pauseReason: "error",
					failure: "storage",
					elapsedMs: goalElapsedMs(previous),
				};
				this.publish(this.goal);
			}
			log.warn("Goal record could not be confirmed", this.session.sessionId, error);
			return false;
		}
		this.goal = goal;
		this.publish(goal);
		return true;
	}

	pause(pauseReason: SessionGoal["pauseReason"], failure?: SessionGoal["failure"]) {
		this.stopGeneration++;
		const goal = this.goal;
		if (goal?.status !== "active") return;
		this.cancel();
		this.save({
			id: goal.id,
			text: goal.text,
			status: "paused",
			elapsedMs: goalElapsedMs(goal),
			pauseReason,
			failure,
		});
	}

	private cancel() {
		const command = this.command;
		this.command = undefined;
		try {
			command?.cancel();
		} catch (error) {
			this.storageFailed = true;
			log.warn("Could not confirm withdrawal of goal input", this.session.sessionId, error);
		}
		this.summaryRequest?.abort();
		this.reviewRequest?.abort();
		this.reviewRequest = undefined;
		this.summaryReady = undefined;
		this.inWork = false;
		this.awaitingInput = false;
		this.userInputs.clear();
		this.continuation = undefined;
	}

	private activate(goal: SessionGoal, resume: boolean, command: PendingInput) {
		this.cancel();
		this.command = command;
		this.autoRuns = 0;
		this.awaitingInput = true;
		if (!resume) this.summary = undefined;
		if (!this.save(goal)) throw new Error("Goal could not be saved");
		if (resume) return;
		const controller = new AbortController();
		this.summaryRequest = controller;
		this.summaryReady = summarizeGoal(this.session, goal.text, controller.signal, this.api?.appendUsage).then(
			(summary) => {
				if (controller.signal.aborted || !this.goal || summary === goal.text) return;
				this.summary = summary;
				this.save(this.goal);
			},
			() => {
				/* Cancellation or unavailable summary: keep the authoritative original. */
			},
		);
	}

	private phase(phase: SessionGoal["phase"]) {
		const goal = this.goal;
		if (!goal || !this.active || goal.phase === phase) return;
		const now = Date.now();
		const next = {
			...goal,
			phase,
			elapsedMs: goalElapsedMs(goal, now),
			runningSince: phase === "approval" || phase === "question" ? undefined : now,
		};
		this.save(next);
	}

	observe(event: AgentSessionEvent) {
		// SDK isStreaming turns false *before* asynchronous settlement hooks finish.
		if (event.type === "agent_start") this.run ??= {};
		if (event.type === "agent_settled") {
			this.run?.onSettled?.();
			this.run = undefined;
		}
		if (!this.active) return;
		if (event.type === "queue_update" && this.session.agent.hasQueuedMessages()) this.reviewRequest?.abort();
		if (event.type === "message_start") {
			const message = event.message;
			if (message.role === "user" && !scheduledRunId(message)) this.userInputs.add(message.timestamp);
			if (message.role === "custom" && message.customType === SUBAGENT_REPORT_CUSTOM_TYPE) this.inWork = true;
		}
		if (event.type === "agent_settled") {
			if (event.aborted) this.pause("user");
			else if (this.awaitingInput || (this.inWork && this.goal?.phase !== "waiting")) {
				// Filtered input, rejected continuation or a failed provider request must not leave a live but idle goal.
				this.pause("error", "execution");
			}
			this.inWork = false;
			this.userInputs.clear();
		}
	}

	/** Only requests that actually carry new input count, not queue notifications or drafts. */
	async context(messages: ContextEvent["messages"]): Promise<ContextEvent["messages"]> {
		const goal = this.goal;
		if (!goal || !this.active) return messages;
		const human =
			this.userInputs.size > 0 &&
			messages.some((m) => m.role === "user" && this.userInputs.has(m.timestamp) && !scheduledRunId(m));
		const entered =
			human &&
			(!this.awaitingInput ||
				messages.some((m) => m.role === "user" && m.timestamp === this.command?.message.timestamp));
		if (!entered && (!this.inWork || this.awaitingInput)) return messages;
		if (this.summaryReady) {
			await this.summaryReady;
			// The SDK checks the cancelled lease again before dispatch.
			if (!this.active || this.goal?.id !== goal.id) return messages;
			this.summaryReady = undefined;
		}
		if (entered) {
			this.userInputs.clear();
			this.autoRuns = 0;
			this.awaitingInput = false;
			this.inWork = true;
		}
		const continuation = this.continuation;
		this.continuation = undefined;
		const accepted =
			continuation &&
			!human &&
			messages.some((m) => m.role === "custom" && m.customType === CONTINUE && m.details === continuation.id);
		if (accepted) this.autoRuns++;
		this.phase("working");
		if (!this.active) return messages;
		return [
			...messages,
			{
				role: "custom",
				customType: RECORD,
				display: false,
				timestamp: Date.now(),
				content: [
					"Active user goal (original):",
					goal.text,
					...(this.summary ? ["Context clarification:", this.summary] : []),
					"Later explicit user corrections take precedence. Ask if unclear. This grants no additional authorization.",
					"Work toward the stated result, verify with available evidence, and give your normal final reply.",
					...(accepted ? [`Address this gap within the user's instructions: ${continuation.reason}`] : []),
					`Elapsed work time: ${Math.floor(goalElapsedMs(goal) / 1000)}s.`,
				].join("\n"),
			},
		];
	}

	async review(event: AgentBeforeSettleEvent): Promise<BoundaryResult | undefined> {
		const goal = this.goal;
		if (!goal || !this.active || !this.inWork || this.awaitingInput) return;
		if (event.outcome !== "completed") {
			if (event.outcome === "aborted") this.pause("user");
			else this.pause("error", "execution");
			return;
		}
		if (event.continue || event.context.pendingMessages.length || this.session.agent.hasQueuedMessages())
			return;
		if (this.pendingReports()) {
			this.phase("waiting");
			return;
		}
		const request = new AbortController();
		this.reviewRequest = request;
		this.phase("reviewing");
		if (!this.active) return;
		try {
			const evidence = { text: goal.text, summary: this.summary, elapsedMs: goalElapsedMs(goal) };
			const result = await reviewGoal(
				this.session,
				evidence,
				event.context.llmMessages,
				request.signal,
				this.api?.appendUsage,
			);
			if (this.reviewRequest !== request || request.signal.aborted || this.session.agent.hasQueuedMessages())
				return;
			if (this.pendingReports()) {
				this.phase("waiting");
				return;
			}
			if (result.status !== "continue") {
				this.save({
					id: goal.id,
					text: goal.text,
					status: result.status === "complete" ? "completed" : "blocked",
					elapsedMs: goalElapsedMs(goal),
					reason: result.reason,
				});
				return;
			}
			if (this.autoRuns >= LIMIT) {
				this.pause("limit");
				return;
			}
			this.continuation = { id: randomUUID(), reason: result.reason };
			this.phase("working");
			if (!this.active) return;
			return {
				entries: [
					...event.entries,
					{
						type: "custom_message",
						customType: CONTINUE,
						display: false,
						// The actual gap is request-only. Never replay a previous directive after stopping.
						content: "Internal goal progress checkpoint.",
						details: this.continuation.id,
					},
				],
				continue: true,
			};
		} catch (error) {
			// A queued correction cancelled verification, but was withdrawn before
			// the provider returned. There is no work for the SDK to dispatch now.
			if (this.reviewRequest === request && request.signal.aborted && !this.session.agent.hasQueuedMessages())
				return this.review(event);
			if (this.reviewRequest === request && !request.signal.aborted) {
				log.warn("Goal review unavailable", this.session.sessionId, error);
				this.pause("error", "review");
			}
		} finally {
			if (this.reviewRequest === request) this.reviewRequest = undefined;
		}
	}

	async apply(input: SessionGoalInput, check: () => void, stop: () => Promise<void>) {
		const prior = this.goal;
		const { action } = input;
		if (!this.api) throw new Error("Goal session is not bound");
		if (this.storageFailed) throw new Error("Reopen this session to verify goal history");
		if (this.changing) throw new Error("Goal change in progress");
		if (
			action === "start"
				? prior && prior.status !== "completed"
				: !prior || prior.id !== input.goalId || prior.status === "completed"
		)
			throw new Error("Goal changed; check the current goal");
		if (action === "pause" && !this.active) throw new Error("Goal is not active");
		if (action === "resume" && this.active) throw new Error("Goal is already active");
		this.changing = true;
		try {
			if (action === "pause" || action === "clear") {
				if (this.active) await stop();
				if (action === "clear") {
					this.summary = undefined;
					if (this.storageFailed || !this.save(null)) throw new Error("Goal could not be cleared");
				}
				return;
			}
			const resume = action === "resume";
			const original = "text" in input ? input.text : prior?.text;
			if (!original?.trim()) throw new Error("Goal text is required");
			const generation = this.stopGeneration;
			// Outside a run this waits for manual compaction and leaves the synchronous
			// agent_settled callback before admission. Never wait out a steerable run.
			if (!this.session.isStreaming) {
				const run = this.run;
				if (run)
					await new Promise<void>((resolve) => {
						run.onSettled = resolve;
					});
				else await this.session.waitForIdle();
				check();
				if (generation !== this.stopGeneration) throw new Error("Goal submission cancelled");
			}
			const admission = () => {
				check();
				if (this.goal?.id !== prior?.id || this.goal?.status !== prior?.status)
					throw new Error("Goal changed");
			};
			// An explicit user command is part of history. Do not expand a goal as a skill or template.
			await new Promise<void>((resolve, reject) => {
				let command: PendingInput | undefined;
				void this.session
					.prompt(resume ? "/goal ▶" : `/goal ${original}`, {
						expandPromptTemplates: false,
						streamingBehavior: "steer",
						assertHostAdmission: admission,
						onPendingInput: (input) => {
							command = input;
						},
						preflightResult: (result) => {
							if (result === "handled" || !command) return reject(new Error("Goal was not admitted"));
							if (generation !== this.stopGeneration) {
								command.cancel();
								return reject(new Error("Goal submission cancelled"));
							}
							const next: SessionGoal = {
								id: resume && prior ? prior.id : randomUUID(),
								text: original,
								status: "active",
								phase: this.pendingInteraction ?? "working",
								elapsedMs: resume && prior ? prior.elapsedMs : 0,
								runningSince: this.pendingInteraction ? undefined : Date.now(),
							};
							this.activate(next, resume, command);
							resolve();
						},
					})
					.then(() => reject(new Error("Goal was not admitted")), reject);
			});
		} finally {
			this.changing = false;
		}
	}
}

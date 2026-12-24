import { randomUUID } from "node:crypto";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type ScheduleChange, type ScheduleDraft, scheduleIssue, scheduleTimes } from "@percho/shared";
import { Type } from "typebox";
import { SCHEDULE_SKILL } from "../agent-docs";
import type { WritableRegisteredSession } from "../session/registry";
import { ScheduleStateConflict } from "./engine";
import { SCHEDULE_FAILURE_TOOL, SCHEDULE_SUCCESS_TOOL } from "./results";
import type { ScheduledSessions } from "./sessions";
import { querySchedules, scheduleError } from "./tool-query";
import { localScheduleTime } from "./tool-time";

const time = Type.String({ description: "Local 24-hour HH:mm" });
const rule = Type.Union([
	Type.Object({ type: Type.Literal("once"), date: Type.String({ description: "YYYY-MM-DD" }), time }),
	Type.Object({
		type: Type.Union([Type.Literal("delay"), Type.Literal("interval")]),
		minutes: Type.Integer({ minimum: 1 }),
	}),
	Type.Object({ type: Type.Literal("daily"), time }),
	Type.Object({
		type: Type.Literal("weekly"),
		days: Type.Array(Type.Integer({ minimum: 0, maximum: 6 }), {
			description: "Sunday=0, Monday=1, …, Saturday=6",
		}),
		time,
	}),
	Type.Object({ type: Type.Literal("monthly"), monthDay: Type.Integer({ minimum: 1, maximum: 31 }), time }),
	Type.Object({
		type: Type.Union([Type.Literal("cron"), Type.Literal("rrule")]),
		expression: Type.String({
			description:
				"Five-field cron, or FREQ=DAILY/WEEKLY/MONTHLY;BYHOUR=n;BYMINUTE=n plus BYDAY=MO,TU for weekly or BYMONTHDAY=n for monthly.",
		}),
	}),
]);

const schedule = Type.Object(
	{
		action: Type.Union([
			Type.Literal("list"),
			Type.Literal("get"),
			Type.Literal("create"),
			Type.Literal("update"),
			Type.Literal("pause"),
			Type.Literal("resume"),
			Type.Literal("end"),
		]),
		patch: Type.Optional(
			Type.Object(
				{
					name: Type.Optional(Type.String()),
					prompt: Type.Optional(Type.String({ minLength: 1 })),
					timeZone: Type.Optional(Type.String({ minLength: 1 })),
					rule: Type.Optional(rule),
					requireResult: Type.Optional(Type.Boolean()),
				},
				{ additionalProperties: false },
			),
		),
		prompt: Type.Optional(
			Type.String({ minLength: 1, description: "Self-contained instructions for create." }),
		),
		requireResult: Type.Optional(
			Type.Boolean({
				description:
					"Set true for checks that must record whether the required work was completed. Omit for replies or reminders.",
			}),
		),
		stopCondition: Type.Optional(
			Type.String({
				minLength: 1,
				maxLength: 1000,
				description: "Explicit user-requested condition for this plan to end itself.",
			}),
		),
		timeZone: Type.Optional(Type.String({ description: "IANA time zone." })),
		mode: Type.Optional(Type.Union([Type.Literal("dedicated"), Type.Literal("fresh"), Type.Literal("wake")])),
		rule: Type.Optional(rule),
		planId: Type.Optional(Type.String({ minLength: 1 })),
		name: Type.Optional(Type.String({ minLength: 1 })),
		status: Type.Optional(
			Type.Union([Type.Literal("active"), Type.Literal("paused"), Type.Literal("ended")]),
		),
		project: Type.Optional(Type.String({ minLength: 1 })),
		limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
		offset: Type.Optional(Type.Integer({ minimum: 0 })),
	},
	{ additionalProperties: false },
);
const actionFields = {
	list: ["name", "status", "project", "limit", "offset"],
	get: ["planId"],
	create: ["prompt", "name", "timeZone", "mode", "rule", "stopCondition", "requireResult"],
	update: ["planId", "patch"],
	pause: ["planId"],
	resume: ["planId"],
	end: ["planId"],
};
const waitForConfirmation = "Ask the user to confirm the draft in Percho before claiming any change.";

function scheduleReply<T>(result: T) {
	return { content: [{ type: "text" as const, text: JSON.stringify(result) }], details: result };
}

function stateConflictReply(planId: string, action: ScheduleChange["action"], error: ScheduleStateConflict) {
	const { planStatus, allowedStatuses } = error;
	return scheduleReply({
		...scheduleError(
			"state_conflict",
			`Cannot ${action} a plan in status ${planStatus}; allowed statuses: ${allowedStatuses.join(" or ")}.`,
			action === "resume" && planStatus === "ended"
				? "If the user wants to restore automatic triggers, offer to create a new plan with the original configuration."
				: `Do not retry this action in status ${planStatus}. Choose an action that fits the current state and the user's intent.`,
		),
		planId,
		planStatus,
		allowedStatuses,
	});
}

const success = Type.Object({
	planId: Type.String({ minLength: 1 }),
	runId: Type.String({ minLength: 1 }),
});
const failure = Type.Object({
	planId: Type.String({ minLength: 1 }),
	runId: Type.Optional(Type.String({ minLength: 1 })),
	reason: Type.String({ minLength: 1, maxLength: 300 }),
});

export function scheduleTools(
	schedules: ScheduledSessions,
	owner: (id: string) => WritableRegisteredSession,
) {
	return [
		{
			name: "schedule",
			label: "Scheduled tasks",
			description: `Query or draft changes to local scheduled tasks. Before any action, read the built-in ${SCHEDULE_SKILL} Skill in a separate call and wait for its result. Skip the read only while its contents remain in context. Drafts need confirmation in Percho.`,
			parameters: schedule,
			execute: async (_id, params, _signal, _update, ctx) => {
				const { action } = params;
				const sessionId = ctx.sessionManager.getSessionId();
				const { session, cwd } = owner(sessionId);
				const unexpected = Object.keys(params).find(
					(key) => key !== "action" && !actionFields[action].includes(key),
				);
				if (unexpected)
					return scheduleReply(
						scheduleError("invalid_arguments", `Action ${action} does not accept ${unexpected}.`),
					);
				if (action === "list" || action === "get") {
					let snapshot: ReturnType<typeof schedules.engine.querySnapshot>;
					try {
						snapshot = schedules.engine.querySnapshot();
					} catch {
						return scheduleReply(scheduleError("unavailable", "Local scheduled task data is unavailable."));
					}
					return scheduleReply(querySchedules(snapshot, { ...params, action }));
				}
				const sessionFile = session.sessionFile;
				if (!sessionFile)
					return scheduleReply(scheduleError("invalid_arguments", "A saved chat is required."));
				const source = { sessionId, sessionFile };
				if (action !== "create") {
					const planId = params.planId?.trim();
					if (!planId)
						return scheduleReply(
							scheduleError(
								"invalid_arguments",
								"Choose the exact planId first.",
								"List matching tasks; ask if more than one matches.",
							),
						);
					if (action === "update" && !Object.keys(params.patch ?? {}).length)
						return scheduleReply(
							scheduleError("invalid_arguments", "Provide only the fields to change in patch."),
						);
					if (action === "end") {
						const activeRuns = schedules.turns.activeRuns(sessionId, planId);
						if (activeRuns.length) {
							try {
								const plan = await schedules.engine.endAuthorizedRun(planId, activeRuns);
								return scheduleReply({
									status: "applied",
									planId,
									planStatus: plan.status,
									next: "Confirm future triggers have ended; finish the current reply.",
								});
							} catch (error) {
								if (error instanceof ScheduleStateConflict) return stateConflictReply(planId, action, error);
								return scheduleReply(
									scheduleError(
										"auto_end_unavailable",
										"This run could not end the plan under its current authorization.",
										"Report the outcome without claiming the plan ended.",
									),
								);
							}
						}
					}
					const intent: ScheduleChange =
						action === "update" ? { action, patch: params.patch ?? {} } : { action };
					try {
						const proposal = await schedules.engine.proposeChange({
							id: randomUUID(),
							source,
							planId,
							intent,
						});
						const previewNextAt = proposal.change.previewNextAt;
						return scheduleReply({
							status: "pending_confirmation",
							proposalId: proposal.id,
							planId,
							change: action,
							planStatus: proposal.change.before.status,
							previewNextAt,
							previewNextAtLocal:
								previewNextAt == null
									? previewNextAt
									: localScheduleTime(proposal.draft.timeZone)(previewNextAt),
							next: waitForConfirmation,
						});
					} catch (error) {
						if (error instanceof ScheduleStateConflict) return stateConflictReply(planId, action, error);
						if (error instanceof Error && error.message === scheduleIssue("notFound"))
							return scheduleReply(
								scheduleError("not_found", "No matching plan.", "List plans to find the exact ID."),
							);
						if (error instanceof Error && error.message === scheduleIssue("noFuture"))
							return scheduleReply(
								scheduleError("no_future", "The proposed schedule has no future occurrence."),
							);
						return scheduleReply(
							scheduleError(
								"change_rejected",
								"The requested change could not be drafted.",
								"Check the latest plan status and the proposed fields before retrying.",
							),
						);
					}
				}
				const prompt = params.prompt?.trim();
				if (!prompt)
					return scheduleReply(
						scheduleError("invalid_arguments", "Provide instructions for the scheduled task."),
					);
				const stopCondition = params.stopCondition?.trim();
				if (params.stopCondition !== undefined && !stopCondition)
					return scheduleReply(
						scheduleError("invalid_arguments", "An automatic stop condition cannot be blank."),
					);
				const draft: ScheduleDraft = {
					cwd,
					name: params.name,
					prompt,
					requireResult: params.requireResult,
					...(stopCondition && { stopCondition }),
					mode: params.mode ?? "dedicated",
					rule: params.rule ?? { type: "daily", time: "09:00" },
					timeZone: params.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
					notify: true,
				};
				const now = Date.now();
				let preview: number[];
				try {
					preview = scheduleTimes(draft.rule, draft.timeZone, now, now, 3);
				} catch {
					return scheduleReply(
						scheduleError("invalid_time", "Invalid rule or time zone.", "Check the time rule in the Skill."),
					);
				}
				if (!preview.length)
					return scheduleReply(scheduleError("no_future", "The schedule has no future occurrence."));
				const id = randomUUID();
				await schedules.engine.propose({ id, draft, source });
				return scheduleReply({
					status: "pending_confirmation",
					proposalId: id,
					preview,
					previewLocal: preview.map(localScheduleTime(draft.timeZone)),
					next: waitForConfirmation,
				});
			},
		} satisfies ToolDefinition<typeof schedule>,
		{
			name: SCHEDULE_FAILURE_TOOL,
			exposure: "model-only",
			label: "Report an incomplete scheduled check",
			description:
				"Call before replying when a scheduled run cannot complete its required work. Use the planId and runId from the active input. Text alone does not record failure; a completed check that found bad news is a success.",
			parameters: failure,
			execute: async (_id, { planId, runId, reason }, _signal, _update, ctx) => {
				const id = ctx.sessionManager.getSessionId();
				owner(id);
				const summary = reason.trim();
				const reportedRunId = schedules.turns.report(id, planId, runId, { status: "failed", summary });
				return {
					content: [{ type: "text", text: "Recorded for this run. Future triggers are unchanged." }],
					details: { planId, runId: reportedRunId, reason: summary },
				};
			},
		} satisfies ToolDefinition<typeof failure>,
		{
			name: SCHEDULE_SUCCESS_TOOL,
			exposure: "model-only",
			label: "Record a completed scheduled check",
			description:
				"Confirm that the required scheduled check was completed. Bad news or no change can be a completed check. If the check could not be completed, report failure instead. Use the planId and runId from the active scheduled input.",
			parameters: success,
			execute: async (_id, { planId, runId }, _signal, _update, ctx) => {
				const id = ctx.sessionManager.getSessionId();
				owner(id);
				schedules.turns.report(id, planId, runId, { status: "done" });
				return {
					content: [
						{ type: "text", text: "Recorded as completed for this run. Future triggers are unchanged." },
					],
					details: { planId, runId },
				};
			},
		} satisfies ToolDefinition<typeof success>,
	];
}

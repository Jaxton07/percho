import { randomUUID } from "node:crypto";
import { type ScheduleDraft, scheduleTimes } from "@percho/shared";
import { Type } from "typebox";
import type { ToolDefinition } from "../pi-backend";
import type { WritableRegisteredSession } from "../session/registry";
import type { ScheduledSessions } from "./sessions";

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

const proposal = Type.Object({
	prompt: Type.String({
		minLength: 1,
		description:
			"Self-contained instructions for each run: identify targets, expected output and any stop conditions.",
	}),
	name: Type.Optional(Type.String()),
	timeZone: Type.Optional(Type.String({ description: "IANA zone such as Asia/Shanghai" })),
	mode: Type.Optional(Type.Union([Type.Literal("dedicated"), Type.Literal("fresh"), Type.Literal("wake")])),
	rule: Type.Optional(rule),
});
const failure = Type.Object({
	planId: Type.String({ minLength: 1 }),
	reason: Type.String({ minLength: 1, maxLength: 300 }),
});
const end = Type.Object({ planId: Type.Optional(Type.String({ minLength: 1 })) });

export function scheduleTools(
	schedules: ScheduledSessions,
	owner: (id: string) => WritableRegisteredSession,
) {
	return [
		{
			name: "propose_schedule",
			label: "Propose a scheduled task",
			description:
				"Propose a local recurring task or one-time reminder. The user must review and confirm the editable draft in Percho; this tool NEVER enables a task. Default: dedicated reusable chat, daily at 09:00 in the local time zone. Use fresh for independent chats. Use wake ONLY when explicitly asked to return to this very conversation. Never claim a proposal has been enabled. delay runs once after N minutes; interval repeats every N minutes. For time windows, bounds, cron, RRULE or uncertain rules, consult Percho docs, tools/schedule.md. Never silently approximate or extend the schedule.",
			parameters: proposal,
			execute: async (_id, params, _signal, _update, ctx) => {
				const sessionId = ctx.sessionManager.getSessionId();
				const { session, cwd } = owner(sessionId);
				const sessionFile = session.sessionFile;
				if (!sessionFile || !params.prompt.trim())
					throw new Error("A saved chat and instructions are required");
				const draft: ScheduleDraft = {
					cwd,
					name: params.name,
					prompt: params.prompt.trim(),
					mode: params.mode ?? "dedicated",
					rule: params.rule ?? { type: "daily", time: "09:00" },
					timeZone: params.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
					notify: true,
				};
				const now = Date.now();
				const preview = scheduleTimes(draft.rule, draft.timeZone, now, now, 3);
				if (!preview.length) throw new Error("The proposed schedule has no future occurrence");
				const id = randomUUID();
				await schedules.engine.propose({ id, draft, source: { sessionId, sessionFile } });
				return {
					content: [
						{
							type: "text",
							text: "Draft ready for review in this chat. Not enabled; the user must confirm it.",
						},
					],
					details: { proposalId: id, preview },
				};
			},
		} satisfies ToolDefinition<typeof proposal>,
		{
			name: "report_schedule_failure",
			label: "Report an incomplete scheduled check",
			description:
				"During an automated run, call this if the requested job could not be completed (for instance missing access or unrecoverable tool errors). A successful check that found a failed CI build or no change is NOT a failure. Get the exact participating planId by calling end_schedule without arguments. This marks only this run, not the plan. Explain the problem in your reply.",
			parameters: failure,
			execute: async (_id, { planId, reason }, _signal, _update, ctx) => {
				const id = ctx.sessionManager.getSessionId();
				owner(id);
				schedules.turns.fail(id, planId, reason);
				return {
					content: [{ type: "text", text: "Recorded for this run. Future triggers are unchanged." }],
					details: { planId, reason },
				};
			},
		} satisfies ToolDefinition<typeof failure>,
		{
			name: "end_schedule",
			label: "End this scheduled task",
			description:
				"Only for a stop condition specified by the user. Call without arguments to see the scheduled tasks being answered in THIS turn. Then pass the exact planId of the task whose condition was met. Ends only its future triggers, not the current reply or another alarm. If attribution is unclear do not end anything.",
			parameters: end,
			execute: async (_id, { planId }, _signal, _update, ctx) => {
				const sessionId = ctx.sessionManager.getSessionId();
				owner(sessionId);
				const eligible = schedules.turns.plans(sessionId);
				if (!planId) {
					const choices = schedules.engine
						.snapshot()
						.plans.filter((plan) => eligible.has(plan.id))
						.map(({ id, name, prompt, status }) => ({ planId: id, name, prompt, status }));
					return { content: [{ type: "text", text: JSON.stringify(choices) }], details: {} };
				}
				if (!eligible.has(planId)) throw new Error("This plan does not belong to the current scheduled turn");
				await schedules.command({ action: "end", planId });
				return {
					content: [
						{ type: "text", text: "The selected schedule has ended. No more triggers will be sent." },
					],
					details: { planId },
				};
			},
		} satisfies ToolDefinition<typeof end>,
	];
}

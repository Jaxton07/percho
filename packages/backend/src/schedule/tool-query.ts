import { basename } from "node:path";
import type { ScheduledPlan, ScheduleRun, ScheduleSnapshot } from "@percho/shared";
import { localScheduleTime } from "./tool-time";

export interface ScheduleQuery {
	action: "list" | "get";
	planId?: string;
	name?: string;
	status?: "active" | "paused" | "ended";
	project?: string;
	limit?: number;
	offset?: number;
}

export function scheduleError(code: string, message: string, next?: string) {
	return { status: "error" as const, code, message, ...(next ? { next } : {}) };
}

const normalized = (text: string) => text.trim().toLowerCase();
const projectName = (cwd: string) => basename(cwd) || cwd;

function summary(plan: ScheduledPlan, latest?: ScheduleRun) {
	const localTime = localScheduleTime(plan.timeZone);
	return {
		planId: plan.id,
		name: plan.name,
		project: projectName(plan.cwd),
		status: plan.status,
		rule: plan.rule,
		timeZone: plan.timeZone,
		nextAt: plan.nextAt ?? null,
		nextAtLocal: plan.nextAt == null ? null : localTime(plan.nextAt),
		...(latest && {
			latestRun: {
				status: latest.status,
				dueAt: latest.dueAt,
				dueAtLocal: localTime(latest.dueAt),
				endedAt: latest.endedAt,
				endedAtLocal: latest.endedAt == null ? null : localTime(latest.endedAt),
			},
		}),
	};
}

export function querySchedules(snapshot: Pick<ScheduleSnapshot, "plans" | "runs">, args: ScheduleQuery) {
	if (args.action === "get") {
		if (!args.planId?.trim()) return scheduleError("invalid_arguments", "Get requires a planId.");
		const plan = snapshot.plans.find((plan) => plan.id === args.planId && plan.status !== "deleted");
		if (!plan) return scheduleError("not_found", "No matching plan.", "List plans to find the exact ID.");
		const latest = snapshot.runs.findLast((run) => run.planId === plan.id);
		return {
			status: "read" as const,
			plan: {
				...summary(plan, latest),
				prompt: plan.prompt,
				mode: plan.mode,
				notify: plan.notify,
				requireResult: Boolean(plan.requireResult),
			},
		};
	}
	const name = args.name && normalized(args.name);
	const project = args.project && normalized(args.project);
	const matches = snapshot.plans.filter(
		(plan) =>
			plan.status !== "deleted" &&
			(!name || normalized(plan.name).includes(name)) &&
			(!project || normalized(plan.cwd) === project || normalized(projectName(plan.cwd)) === project) &&
			(!args.status || plan.status === args.status),
	);
	const offset = args.offset ?? 0;
	const limit = args.limit ?? 20;
	const page = matches.slice(offset, offset + limit);
	const wanted = new Set(page.map(({ id }) => id));
	const latest = new Map<string, ScheduleRun>();
	for (let index = snapshot.runs.length - 1; index >= 0 && wanted.size; index--) {
		const run = snapshot.runs[index];
		if (run && wanted.delete(run.planId)) latest.set(run.planId, run);
	}
	return {
		status: "read" as const,
		items: page.map((plan) => summary(plan, latest.get(plan.id))),
		total: matches.length,
		...(offset + page.length < matches.length && { nextOffset: offset + page.length }),
	};
}

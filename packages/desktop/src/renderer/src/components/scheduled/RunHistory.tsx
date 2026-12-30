import type { ScheduledPlan, ScheduleRun } from "@percho/shared";
import { useEffect, useRef, useState } from "react";
import { useI18nStore, useT } from "../../i18n";
import { formatScheduledTime, scheduleDiagnostic, scheduledPlanName } from "../../lib/scheduled-display";
import { useEdgeFade } from "../../lib/use-edge-fade";
import {
	commandScheduledTask,
	openScheduledRun,
	type ScheduledUnavailable,
	scheduledRunUnavailable,
} from "../../stores/scheduled-tasks";
import { pushToast } from "../../stores/toasts";
import { ChevronRightIcon } from "../icons";
import { DatePicker } from "./DatePicker";

const DAY = 86_400_000;

function zonedDay(format: Intl.DateTimeFormat, at: number) {
	const parts = format.formatToParts(at);
	return ["year", "month", "day"].map((part) => parts.find(({ type }) => type === part)?.value).join("-");
}

function dayFormat(timeZone: string) {
	return new Intl.DateTimeFormat("en-US", {
		timeZone,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
	});
}

function useHistoryClock(timeZone: string, now?: number) {
	const [currentTime, setCurrentTime] = useState(Date.now);
	useEffect(() => {
		if (now !== undefined) return;
		const format = dayFormat(timeZone);
		let timer: ReturnType<typeof setTimeout>;
		function update() {
			const at = Date.now();
			const day = zonedDay(format, at);
			setCurrentTime((previous) => (zonedDay(format, previous) === day ? previous : at));
			// Find the date boundary itself: a plan's local day need not last 24 hours.
			let low = at;
			let high = at + 2 * DAY;
			while (high - low > 1) {
				const mid = Math.floor((low + high) / 2);
				if (zonedDay(format, mid) === day) low = mid;
				else high = mid;
			}
			timer = setTimeout(update, high - Date.now());
		}
		update();
		return () => clearTimeout(timer);
	}, [timeZone, now]);
	return now ?? currentTime;
}

export function historyCalendar(plan: ScheduledPlan, runs: readonly ScheduleRun[], now = Date.now()) {
	const format = dayFormat(plan.timeZone);
	const today = Date.parse(zonedDay(format, now));
	const dateAt = (offset: number) => new Date(today - offset * DAY).toISOString().slice(0, 10);
	const newest = dateAt(0);
	const oldest = dateAt(29);
	const dates = Array.from({ length: 30 }, (_, offset) => dateAt(offset));
	const grouped = new Map<string, ScheduleRun[]>();
	for (const run of runs.filter((run) => run.planId === plan.id).sort((a, b) => b.dueAt - a.dueAt)) {
		// For manual runs the service sets dueAt to the request time; for scheduled ones it is the original due time.
		const day = zonedDay(format, run.dueAt);
		if (day > newest || day < oldest) continue;
		const existing = grouped.get(day);
		if (existing) existing.push(run);
		else grouped.set(day, [run]);
	}
	return { dates, grouped };
}

export function RunHistory({
	plan,
	runs,
	now,
	availability,
	unavailable,
	failureRunId,
	onRun,
}: {
	plan: ScheduledPlan;
	runs: readonly ScheduleRun[];
	now?: number;
	availability?: ReadonlyMap<string, ScheduledUnavailable | null>;
	unavailable?: { runId: string; reason: ScheduledUnavailable } | null;
	failureRunId?: string;
	onRun: (planId: string, runId: string, trigger: HTMLElement) => void;
}) {
	const t = useT();
	const language = useI18nStore((s) => s.language);
	const [selected, setSelected] = useState("");
	const scroll = useRef<HTMLDivElement>(null);
	useEdgeFade(scroll);
	useEffect(() => {
		if (failureRunId && scroll.current) scroll.current.scrollTop = 0;
	}, [failureRunId]);
	const currentTime = useHistoryClock(plan.timeZone, now);
	const { dates, grouped } = historyCalendar(plan, runs, currentTime);
	const date = dates.includes(selected) ? selected : "";
	const failure = failureRunId
		? runs.find((run) => run.id === failureRunId && run.planId === plan.id && run.status === "failed")
		: undefined;
	const groups = [...grouped]
		.filter(([day]) => !date || day === date)
		.map(([day, items]) => [day, failure ? items.filter((item) => item.id !== failure.id) : items] as const)
		.filter(([, items]) => items.length > 0);
	const heading = new Intl.DateTimeFormat(language, { dateStyle: "long", timeZone: "UTC" });
	const format = (at: number) => formatScheduledTime(at, plan.timeZone, language);
	return (
		<div ref={scroll} className="edge-fade h-full overflow-y-auto">
			<div data-chat-column className="scheduled-history">
				<header className="mb-6 flex flex-wrap items-end justify-between gap-3">
					<div>
						<p className="mb-1 text-ui-13 text-ink-dim">{t("scheduledTasks.history")}</p>
						<h1 className="text-ui-19 font-semibold text-ink">{scheduledPlanName(t, plan)}</h1>
						<p className="mt-1 text-ui-13 text-ink-dim">
							{t("scheduledTasks.historyRange", { zone: plan.timeZone })}
						</p>
					</div>
					<div className="flex items-center gap-1">
						<DatePicker
							value={date}
							onChange={setSelected}
							allowed={dates}
							placeholder={t("scheduledTasks.date")}
						/>
					</div>
				</header>
				{failure && (
					<ReviewedFailure
						key={failure.id}
						run={failure}
						format={format}
						unavailable={
							(unavailable?.runId === failure.id ? unavailable.reason : undefined) ??
							(failure.session && availability?.get(failure.session.sessionId)) ??
							scheduledRunUnavailable(failure)
						}
					/>
				)}
				{!groups.length && !failure && (
					<p className="py-8 text-center text-ui-14 text-ink-dim">{t("scheduledTasks.emptyHistory")}</p>
				)}
				{groups.map(([day, items]) => (
					<section key={day} className="mb-6" aria-label={day}>
						<h2 className="mb-2 text-ui-14 font-semibold text-ink-2">{heading.format(Date.parse(day))}</h2>
						<div className="overflow-hidden rounded-xl border border-border">
							{items.map((run) => {
								const reason =
									unavailable?.runId === run.id
										? unavailable.reason
										: ((run.session && availability?.get(run.session.sessionId)) ??
											scheduledRunUnavailable(run));
								const content = (
									<>
										<span className="min-w-0 flex-1">
											<span className="block break-words text-ui-14 font-medium text-ink">
												{(run.status === "done" || run.status === "unreported"
													? run.summary
													: scheduleDiagnostic(t, run.summary)) || t(`scheduledTasks.${run.trigger}`)}
											</span>
											<span className="mt-1 block text-ui-12 text-ink-dim">
												{t(run.trigger === "manual" ? "scheduledTasks.requested" : "scheduledTasks.due", {
													when: format(run.dueAt),
												})}
												{run.startedAt !== undefined &&
													` · ${t("scheduledTasks.started", { when: format(run.startedAt) })}`}
											</span>
											{reason && plan.mode !== "memory" && (
												<span className="mt-1 block text-ui-12 text-ink-dim">
													{t(`scheduledTasks.${reason}`)}
												</span>
											)}
										</span>
										<span className="scheduled-run-status text-ui-12" data-status={run.status}>
											{t(`scheduledTasks.${run.status}`)}
										</span>
									</>
								);
								return reason && !(run.status === "failed" && plan.mode !== "memory") ? (
									<div key={run.id} className="scheduled-run-row">
										{content}
									</div>
								) : (
									<button
										key={run.id}
										type="button"
										className="scheduled-run-row hover:bg-hover"
										onClick={(e) => onRun(plan.id, run.id, e.currentTarget)}
									>
										{content}
										<ChevronRightIcon size={14} />
									</button>
								);
							})}
						</div>
					</section>
				))}
			</div>
		</div>
	);
}

function ReviewedFailure({
	run,
	format,
	unavailable,
}: {
	run: ScheduleRun;
	format(at: number): string;
	unavailable?: ScheduledUnavailable | null;
}) {
	const t = useT();
	const heading = useRef<HTMLHeadingElement>(null);
	const { planId, id, needsReview } = run;
	useEffect(() => {
		heading.current?.focus({ preventScroll: true });
	}, []);
	useEffect(() => {
		if (!needsReview) return;
		void commandScheduledTask({ action: "reviewFailure", planId, runId: id }).catch(() => {
			pushToast("warning", "scheduledTasks.reviewFailureFailed");
		});
	}, [planId, id, needsReview]);
	return (
		<section data-scheduled-failure-details={id} className="mb-6 rounded-xl border border-border p-4">
			<div className="flex flex-wrap items-baseline justify-between gap-2">
				<h2 ref={heading} tabIndex={-1} className="text-ui-14 font-semibold text-ink outline-none">
					{t("scheduledTasks.failureDetails")}
				</h2>
				<span className="scheduled-run-status text-ui-12" data-status="failed">
					{t("scheduledTasks.failed")}
				</span>
			</div>
			<p className="mt-1 text-ui-12 text-ink-dim">{format(run.endedAt ?? run.dueAt)}</p>
			<p className="mt-3 text-ui-14 break-words whitespace-pre-wrap text-ink">
				{scheduleDiagnostic(t, run.summary) || t("scheduledTasks.failureReasonUnavailable")}
			</p>
			{unavailable ? (
				<p className="mt-2 text-ui-12 text-ink-dim">{t(`scheduledTasks.${unavailable}`)}</p>
			) : (
				<button
					type="button"
					className="scheduled-card-action mt-3 px-3 text-ui-12"
					onClick={(event) => void openScheduledRun(planId, id, event.currentTarget, "session")}
				>
					{t("scheduledTasks.chat")}
				</button>
			)}
		</section>
	);
}

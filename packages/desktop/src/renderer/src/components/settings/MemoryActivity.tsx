import { MEMORY_QUERY_TIMEOUT_MINUTES, type MemoryCommand, type MemoryTask } from "@percho/shared";
import { type ComponentProps, useEffect, useMemo, useRef, useState } from "react";
import { type Translate, useI18nStore, useT } from "../../i18n";
import { useEdgeFade } from "../../lib/use-edge-fade";
import { CheckIcon, ChevronRightIcon, RefreshIcon, TodoSpinnerIcon } from "../icons";
import { Tooltip } from "../ui/Tooltip";
import "./memory-activity.css";

interface Controls {
	enabled: boolean;
	busy: boolean;
	send: (command: MemoryCommand) => Promise<void>;
}

function localDay(time: number) {
	const d = new Date(time);
	return d.setHours(0, 0, 0, 0);
}
function useToday() {
	const [day, setDay] = useState(() => localDay(Date.now()));
	useEffect(() => {
		const next = new Date(day);
		next.setDate(next.getDate() + 1);
		const update = () => setDay(localDay(Date.now()));
		const timer = setTimeout(update, Math.max(0, +next - Date.now()));
		window.addEventListener("focus", update);
		return () => {
			clearTimeout(timer);
			window.removeEventListener("focus", update);
		};
	}, [day]);
	return day;
}

const issue = (task: MemoryTask) => task.status === "failed" || task.status === "interrupted";
const active = (task: MemoryTask) => task.status === "running" || task.status === "queued";
function reason(task: MemoryTask, t: Translate) {
	const error = task.error ?? "";
	if (task.queryIssue)
		return t(`memory.queryError.${task.queryIssue}`, { minutes: MEMORY_QUERY_TIMEOUT_MINUTES });
	if (/timeout|timed out/i.test(error)) return t("memory.timeout");
	if (error.includes("Unconfirmed messages")) return t("memory.unconfirmed");
	if (error.includes("model unavailable")) return t("memory.unavailable");
	if (error.includes("Pending memory version changed")) return t("memory.versionConflict");
	if (error.includes("query cancelled")) return t("memory.cancelled");
	if (task.status === "interrupted" || error.includes("Interrupted.")) return t("memory.stopped");
	return task.status === "failed" ? t("memory.failedReason") : null;
}

function TipButton({ label, ...props }: ComponentProps<"button"> & { label: string }) {
	const [hover, setHover] = useState(false);
	const [focus, setFocus] = useState(false);
	return (
		<Tooltip label={label} open={hover || focus} zIndex={60}>
			<button
				type="button"
				{...props}
				onMouseEnter={() => setHover(true)}
				onMouseLeave={() => setHover(false)}
				onFocus={(event) => setFocus(event.currentTarget.matches(":focus-visible"))}
				onBlur={() => setFocus(false)}
			/>
		</Tooltip>
	);
}

function TaskButton({ task, enabled, busy, send }: Controls & { task: MemoryTask }) {
	const t = useT();
	const [retrying, setRetrying] = useState(false);
	if (!enabled || task.kind === "query" || task.status === "done") return null;
	const action = issue(task) ? "retry" : task.status === "paused" ? "resume" : "pause";
	const label = action === "retry" ? t("media.retry") : t(`memory.${action}`);
	const click = () => send({ action, taskId: task.id });
	if (action === "retry")
		return (
			<TipButton
				label={label}
				aria-label={label}
				disabled={busy}
				className="flex size-7 items-center justify-center rounded-lg text-ink-2 enabled:hover:bg-hover disabled:opacity-50"
				onClick={async () => {
					setRetrying(true);
					try {
						await click();
					} finally {
						setRetrying(false);
					}
				}}
			>
				<RefreshIcon size={14} className={retrying ? "motion-safe:animate-spin" : undefined} />
			</TipButton>
		);
	return (
		<button
			type="button"
			disabled={busy}
			onClick={click}
			className="flex items-center gap-1.5 rounded-lg border border-border px-2.5 py-1 text-ui-12 font-medium hover:bg-hover disabled:opacity-50"
		>
			{action === "pause" && (
				<svg
					width="12"
					height="12"
					viewBox="0 0 12 12"
					stroke="currentColor"
					strokeWidth="1.6"
					strokeLinecap="round"
					aria-hidden="true"
				>
					<path d="M4 2.5v7m4-7v7" />
				</svg>
			)}
			{label}
		</button>
	);
}

function Backfill({ task, started, controls }: { task: MemoryTask; started: string; controls: Controls }) {
	const t = useT();
	const pct = task.total ? Math.min(100, Math.floor((task.completed / task.total) * 100)) : 0;
	const running = task.status === "running";
	const tokens = task.attempts.reduce((sum, a) => sum + a.tokens, 0);
	return (
		<article className="rounded-xl border border-border p-4">
			<div className="flex items-center gap-3">
				<div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
					<b className="font-medium">{t("memory.backfill")}</b>
					<span role="status" className="flex items-center gap-1.5 text-ui-12">
						{running && <TodoSpinnerIcon size={12} className="motion-safe:animate-spin" />}
						{task.status === "done" && <CheckIcon />}
						{t(task.status === "queued" ? "memory.queuedShort" : `memory.${task.status}`)}
					</span>
				</div>
				<TaskButton task={task} {...controls} />
			</div>
			{task.total > 0 && (
				<>
					<div className="mt-3 flex items-center justify-between gap-2 text-ui-12 tabular-nums">
						<span>{t("memory.progress", { done: task.completed, total: task.total })}</span>
						<span className="font-medium">{pct}%</span>
					</div>
					<div
						role="progressbar"
						aria-label={t("memory.backfill")}
						aria-valuenow={task.completed}
						aria-valuemax={task.total}
						className="mt-2 h-1 rounded-full bg-hover"
					>
						<div
							className={`relative h-full overflow-hidden rounded-full motion-safe:transition-[width] motion-safe:duration-400 ${running ? "memory-fill bg-ink" : "bg-ink-dim"}`}
							style={{ width: `${Math.min(100, (task.completed / task.total) * 100)}%` }}
						/>
					</div>
				</>
			)}
			<div className="mt-3 flex flex-wrap justify-between gap-1 text-ui-12 text-ink-dim tabular-nums">
				<span>{t("memory.started", { when: started })}</span>
				<span>
					{tokens.toLocaleString()} {t("memory.tokens")}
				</span>
			</div>
			{task.status === "paused" && task.error && (
				<p className="mt-2 text-ui-12 text-warn">{reason(task, t)}</p>
			)}
		</article>
	);
}

function DayRows({
	tasks,
	clock,
	controls,
}: {
	tasks: MemoryTask[];
	clock: Intl.DateTimeFormat;
	controls: Controls;
}) {
	const t = useT();
	const ref = useRef<HTMLDivElement>(null);
	useEdgeFade(ref);
	return (
		<div ref={ref} className="memory-rows thin-scrollbar edge-fade mt-2 overflow-y-auto overscroll-contain">
			{!tasks.length && <p className="py-16 text-center text-ui-12 text-ink-dim">{t("memory.dayEmpty")}</p>}
			{tasks.map((task) => {
				const message = issue(task) || task.status === "paused" ? reason(task, t) : null;
				return (
					<div key={task.id} className="flex min-h-12 items-center gap-3 border-b border-border py-2">
						<span className="text-ui-12 text-ink-dim tabular-nums">{clock.format(task.createdAt)}</span>
						<div className="min-w-0 flex-1">
							{t(`memory.${task.kind}`)}
							{message && <p className="mt-0.5 text-ui-12 text-ink-dim">{message}</p>}
						</div>
						<span className={`text-ui-12 ${issue(task) ? "text-warn" : "text-ink-dim"}`}>
							{t(task.status === "queued" ? "memory.queuedShort" : `memory.${task.status}`)}
						</span>
						<TaskButton task={task} {...controls} />
					</div>
				);
			})}
		</div>
	);
}

export function MemoryActivity({ tasks, ...controls }: Controls & { tasks: MemoryTask[] }) {
	const t = useT();
	const lang = useI18nStore((s) => s.language);
	const locale = lang === "zh" ? "zh-CN" : "en-US";
	const today = useToday();
	const [selected, select] = useState<number | null>(null);
	const [filter, setFilter] = useState(false);
	const day = selected ?? today;
	const date = new Date(day),
		year = date.getFullYear(),
		month = date.getMonth();
	const at = (d: number) => +new Date(year, month, d);
	const format = useMemo(
		() => ({
			month: new Intl.DateTimeFormat(locale, { year: "numeric", month: "long" }),
			day: new Intl.DateTimeFormat(locale, { month: "short", day: "numeric" }),
			weekday: new Intl.DateTimeFormat(locale, { weekday: "narrow" }),
			time: new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }),
		}),
		[locale],
	);
	const [, tick] = useState(0);
	const now = Date.now();
	const cards: MemoryTask[] = [];
	const days = new Map<number, MemoryTask[]>();
	let expires = Infinity;
	for (const task of tasks.slice().reverse()) {
		const until = (task.endedAt ?? 0) + 1200;
		if (
			task.kind === "backfill" &&
			(active(task) || task.status === "paused" || (task.status === "done" && until > now))
		) {
			cards.push(task);
			if (task.status === "done") expires = Math.min(expires, until);
			continue;
		}
		const key = localDay(task.createdAt);
		const group = days.get(key);
		if (group) group.push(task);
		else days.set(key, [task]);
	}
	useEffect(() => {
		if (!Number.isFinite(expires)) return;
		const timer = setTimeout(() => tick((v) => v + 1), Math.max(0, expires - Date.now()));
		return () => clearTimeout(timer);
	}, [expires]);
	const records = days.get(day) ?? [];
	const errors = records.filter(issue);
	const filtered = filter && errors.length > 0;
	function choose(value: number) {
		select(value === today ? null : value);
		setFilter(false);
	}
	function move(delta: number) {
		const last = Math.min(today, +new Date(year, month + delta + 1, 0));
		const first = +new Date(year, month + delta, 1);
		choose([...days.keys()].find((key) => key >= first && key <= last) ?? last);
	}
	const earliest = tasks[0]?.createdAt ?? today;
	const count = (n: number) => t("memory.records", { count: n });
	const problems = (n: number) => t("memory.issues", { count: n });
	const nav = "flex size-6 items-center justify-center rounded-md enabled:hover:bg-hover disabled:opacity-30";
	return (
		<section className="memory-activity flex flex-col gap-5 pt-4">
			<h3 className="font-medium">{t("memory.history")}</h3>
			{cards.map((task) => (
				<Backfill
					key={task.id}
					task={task}
					started={`${localDay(task.createdAt) === today ? t("memory.today") : format.day.format(task.createdAt)} ${format.time.format(task.createdAt)}`}
					controls={controls}
				/>
			))}
			<div className="memory-calendar">
				<div>
					<div className="flex h-8 items-center gap-1">
						<b className="mr-auto font-medium">{format.month.format(day)}</b>
						<button
							type="button"
							className="mr-1 rounded-md px-2 py-1 text-ui-12 text-ink-dim hover:bg-hover"
							onClick={() => choose(today)}
						>
							{t("memory.today")}
						</button>
						<button
							type="button"
							className={nav}
							disabled={at(1) <= earliest}
							aria-label={t("scheduleForm.previousMonth")}
							onClick={() => move(-1)}
						>
							<ChevronRightIcon className="rotate-180" />
						</button>
						<button
							type="button"
							className={nav}
							disabled={+new Date(year, month + 1, 1) > today}
							aria-label={t("scheduleForm.nextMonth")}
							onClick={() => move(1)}
						>
							<ChevronRightIcon />
						</button>
					</div>
					<div className="mt-2 grid grid-cols-7 text-center text-ui-12 leading-8 text-ink-dim">
						{[1, 2, 3, 4, 5, 6, 7].map((i) => (
							<span key={i}>{format.weekday.format(new Date(2024, 0, i))}</span>
						))}
					</div>
					<div className="grid grid-cols-7">
						{Array.from({ length: new Date(year, month + 1, 0).getDate() }, (_, i) => {
							const stamp = at(i + 1);
							const entries = days.get(stamp) ?? [];
							const bad = entries.filter(issue).length;
							const label = [
								format.day.format(stamp),
								count(entries.length),
								...(bad ? [problems(bad)] : []),
							].join(" · ");
							const color = bad
								? "bg-warn"
								: entries.every((r) => r.status === "done")
									? "memory-success"
									: "bg-ink-dim";
							return (
								<div
									key={stamp}
									className="flex justify-center"
									style={i === 0 ? { gridColumnStart: ((new Date(stamp).getDay() + 6) % 7) + 1 } : undefined}
								>
									<TipButton
										label={label}
										className="memory-day relative my-0.5 flex size-9 items-center justify-center rounded-full text-ui-12 tabular-nums disabled:text-ink-faint"
										disabled={stamp > today}
										aria-current={stamp === today ? "date" : undefined}
										aria-pressed={stamp === day}
										aria-label={label}
										onClick={() => choose(stamp)}
									>
										<span className="mb-1.5">{i + 1}</span>
										{entries.length > 0 && (
											<i className={`absolute bottom-1 size-1.5 rounded-full ${color}`} />
										)}
									</TipButton>
								</div>
							);
						})}
					</div>
					<div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-1 text-ui-12 text-ink-dim">
						<span className="flex items-center gap-2">
							<i className="memory-success size-1.5 rounded-full" />
							{t("memory.successDays")}
						</span>
						<span className="flex items-center gap-2">
							<i className="size-1.5 rounded-full bg-warn" />
							{t("memory.issueDays")}
						</span>
					</div>
				</div>
				<div className="min-w-0">
					<div className="flex h-8 items-center gap-2">
						<b className="font-medium">{format.day.format(day)}</b>
						<span className="text-ui-12 text-ink-dim">{count(records.length)}</span>
						{errors.length > 0 && (
							<button
								type="button"
								aria-pressed={filtered}
								onClick={() => setFilter(!filtered)}
								className="ml-auto rounded-md px-2 py-1 text-ui-12 text-warn hover:bg-hover"
							>
								{filtered ? t("memory.showAll") : problems(errors.length)}
							</button>
						)}
					</div>
					<DayRows
						key={`${day}-${filtered}`}
						tasks={filtered ? errors : records}
						clock={format.time}
						controls={controls}
					/>
				</div>
			</div>
		</section>
	);
}

import type { ScheduleCommand, ScheduledPlan, ScheduleRun, ScheduleSession } from "@percho/shared";
import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { type Translate, useI18nStore, useT } from "../../i18n";
import { formatScheduledTime, scheduleDiagnostic, scheduledPlanName } from "../../lib/scheduled-display";
import { useEdgeFade } from "../../lib/use-edge-fade";
import { changeMemory } from "../../stores/memory";
import { type ScheduledUnavailable, scheduledRunUnavailable } from "../../stores/scheduled-tasks";
import { pushToast } from "../../stores/toasts";
import { ClockIcon, FilterIcon, MoreIcon, PlusIcon, SearchIcon } from "../icons";
import { ContextMenu, type ContextMenuItem } from "../ui/ContextMenu";
import { Tooltip } from "../ui/Tooltip";
import "./scheduled-pages.css";

function CardHint({
	label,
	children,
	className,
}: {
	label?: string;
	children: ReactNode;
	className?: string;
}) {
	const [open, setOpen] = useState(false);
	return (
		<span className={className} onPointerEnter={() => setOpen(true)} onPointerLeave={() => setOpen(false)}>
			{label ? (
				<Tooltip align="end" label={label} open={open}>
					{children}
				</Tooltip>
			) : (
				children
			)}
		</span>
	);
}

export function targetForPlan(
	plan: ScheduledPlan,
	runs: readonly ScheduleRun[],
): ScheduleSession | undefined {
	if (plan.mode !== "fresh") return plan.target;
	return runs.reduce<ScheduleRun | undefined>(
		(latest, run) =>
			run.planId === plan.id && !scheduledRunUnavailable(run) && (!latest || run.dueAt >= latest.dueAt)
				? run
				: latest,
		undefined,
	)?.session;
}

function ruleText(plan: ScheduledPlan, t: Translate, language: string) {
	const { rule } = plan;
	switch (rule.type) {
		case "once":
			return t("scheduledTasks.once", { when: `${rule.date} ${rule.time}` });
		case "delay":
			return t("scheduledTasks.delay", rule);
		case "interval":
			return t("scheduledTasks.interval", rule);
		case "daily":
			return t("scheduledTasks.daily", rule);
		case "weekly": {
			const weekday = new Intl.DateTimeFormat(language, { weekday: "short", timeZone: "UTC" });
			return t("scheduledTasks.weekly", {
				time: rule.time,
				days: rule.days.map((day) => weekday.format(Date.UTC(2026, 0, 4 + day))).join(" · "),
			});
		}
		case "monthly":
			return t("scheduledTasks.monthly", { day: rule.monthDay, time: rule.time });
		case "cron":
		case "rrule":
			return t(`scheduledTasks.${rule.type}`, rule);
	}
}

export function PlanCards({
	plans,
	runs,
	onAdd,
	onEdit,
	onChat,
	onHistory,
	onCommand,
	availability,
	unavailableModels,
	focusPlanId,
	allowCreate = true,
}: {
	plans: readonly ScheduledPlan[];
	runs: readonly ScheduleRun[];
	allowCreate?: boolean;
	focusPlanId?: string;
	availability?: ReadonlyMap<string, ScheduledUnavailable | null>;
	unavailableModels?: ReadonlySet<string>;
	onAdd: () => void;
	onEdit: (plan: ScheduledPlan) => void;
	onChat: (planId: string, target: ScheduleSession, trigger: HTMLElement) => void;
	onHistory: (planId: string, trigger: HTMLElement) => void;
	onCommand: (command: ScheduleCommand) => void;
}) {
	const t = useT();
	const language = useI18nStore((s) => s.language);
	const [search, setSearch] = useState("");
	const scroll = useRef<HTMLDivElement>(null);
	const focusCard = useRef<HTMLElement>(null);
	useEdgeFade(scroll);
	useLayoutEffect(() => {
		const list = scroll.current;
		const card = focusCard.current;
		if (!focusPlanId || !list || !card) return;
		// Scroll only the list, not the outer viewport that animates between lanes.
		const bounds = list.getBoundingClientRect();
		const target = card.getBoundingClientRect();
		if (target.top < bounds.top || target.bottom > bounds.bottom)
			list.scrollTop += target.top - bounds.top - 12;
		card.focus({ preventScroll: true });
	}, [focusPlanId]);
	const [filter, setFilter] = useState<"all" | ScheduledPlan["status"]>("all");
	const [sort, setSort] = useState<"sortNext" | "sortNewest" | "sortName">("sortNext");
	const [menu, setMenu] = useState<{ element: HTMLElement; planId?: string }>();
	const current = menu?.planId ? plans.find((plan) => plan.id === menu.planId) : undefined;
	const options: ContextMenuItem[] = menu?.planId
		? current && current.status !== "deleted"
			? [
					...(current.mode === "memory"
						? []
						: [{ key: "edit", label: t("scheduledTasks.edit"), onSelect: () => onEdit(current) }]),
					...(
						[
							"run",
							...(current.status === "active"
								? (["pause", "end"] as const)
								: current.status === "paused"
									? (["resume", "end"] as const)
									: []),
							"delete",
						] as const
					)
						.filter((action) => current.mode !== "memory" || (action !== "end" && action !== "delete"))
						.map((action) => ({
							key: action,
							label: t(`scheduledTasks.${action}`),
							danger: action === "delete",
							separatorBefore: action === "delete",
							onSelect: () => onCommand({ action, planId: current.id }),
						})),
				]
			: []
		: [
				...(["all", "active", "paused", "ended", "deleted"] as const).map((key) => ({
					key,
					label: t(`scheduledTasks.${key}`),
					icon: filter === key ? "✓" : "",
					onSelect: () => setFilter(key),
				})),
				...(["sortNext", "sortNewest", "sortName"] as const).map((key, i) => ({
					key,
					label: t(`scheduledTasks.${key}`),
					icon: sort === key ? "✓" : "",
					separatorBefore: i === 0,
					onSelect: () => setSort(key),
				})),
			];
	const query = search.trim().toLocaleLowerCase(language);
	const cards = plans
		.filter(
			(plan) =>
				(filter === "all" ? plan.status !== "deleted" : plan.status === filter) &&
				`${scheduledPlanName(t, plan)}\n${plan.prompt}\n${plan.cwd}`
					.toLocaleLowerCase(language)
					.includes(query),
		)
		.sort((a, b) => {
			if (sort === "sortName") return a.name.localeCompare(b.name, language);
			if (sort === "sortNewest") return b.anchorAt - a.anchorAt;
			return (a.nextAt ?? Infinity) - (b.nextAt ?? Infinity) || b.anchorAt - a.anchorAt;
		});
	const priority = { approval: 4, running: 3, queued: 2, missed: 1 };
	const currentRuns = new Map<string, keyof typeof priority>();
	for (const run of runs) {
		const status = run.status;
		if (status !== "approval" && status !== "running" && status !== "queued" && status !== "missed") continue;
		const current = currentRuns.get(run.planId);
		if (!current || priority[status] > priority[current]) currentRuns.set(run.planId, status);
	}
	return (
		<div ref={scroll} className="edge-fade scheduled-list h-full overflow-y-auto">
			<header className="scheduled-list-header">
				<h1 className="text-ui-19 font-semibold text-ink">{t("scheduledTasks.title")}</h1>
				<div className="flex flex-wrap items-center gap-2">
					<button
						type="button"
						className="scheduled-icon"
						aria-label={t("scheduledTasks.filter")}
						aria-haspopup="menu"
						aria-expanded={Boolean(menu && !menu.planId)}
						onClick={(e) => setMenu({ element: e.currentTarget })}
					>
						<FilterIcon size={16} />
					</button>
					<label className="scheduled-search">
						<SearchIcon size={16} />
						<input
							type="search"
							placeholder={t("scheduledTasks.search")}
							aria-label={t("scheduledTasks.search")}
							value={search}
							onChange={(e) => setSearch(e.currentTarget.value)}
						/>
					</label>
					{allowCreate && (
						<button type="button" className="scheduled-add" onClick={onAdd}>
							<PlusIcon size={16} />
							{t("scheduledTasks.add")}
						</button>
					)}
				</div>
			</header>
			<div className="scheduled-cards">
				{cards.map((plan) => {
					const target = targetForPlan(plan, runs);
					const name = scheduledPlanName(t, plan);
					const reason = target ? availability?.get(target.sessionId) : "firstRun";
					const next =
						plan.nextAt !== undefined && plan.status === "active"
							? t("scheduledTasks.next", { when: formatScheduledTime(plan.nextAt, plan.timeZone, language) })
							: t(`scheduledTasks.${plan.status}`);
					const current = currentRuns.get(plan.id);
					const status =
						current && (current !== "missed" || plan.status === "ended")
							? plan.status === "active"
								? t(`scheduledTasks.${current}`)
								: `${next} · ${t(`scheduledTasks.${current}`)}`
							: next;
					const problem =
						scheduleDiagnostic(t, plan.problem) ||
						(unavailableModels?.has(plan.id) ? t("scheduledTasks.modelUnavailable") : undefined);
					const statusText = problem ? `${t("scheduledTasks.needsAttention")} · ${problem}` : status;
					const rule = ruleText(plan, t, language);
					const chatReason = reason ? t(`scheduledTasks.${reason}`) : undefined;
					return (
						<article
							key={plan.id}
							className="scheduled-card text-ui-14"
							aria-label={name}
							ref={plan.id === focusPlanId ? focusCard : undefined}
							tabIndex={plan.id === focusPlanId ? -1 : undefined}
						>
							<header className="flex min-w-0 items-center gap-2">
								<ClockIcon size={16} className="shrink-0 text-ink-dim" />
								<CardHint label={name} className="min-w-0 flex-1">
									<h2 className="truncate font-semibold text-ink">{name}</h2>
								</CardHint>
								{plan.status !== "deleted" && (
									<button
										type="button"
										className="scheduled-icon -mr-1.5"
										aria-label={t("scheduledTasks.more")}
										aria-haspopup="menu"
										aria-expanded={menu?.planId === plan.id}
										onClick={(e) => setMenu({ element: e.currentTarget, planId: plan.id })}
									>
										<MoreIcon size={16} />
									</button>
								)}
							</header>
							<CardHint label={rule}>
								<span className="truncate text-ink-2">{rule}</span>
							</CardHint>
							<CardHint label={statusText}>
								<span className="truncate text-ui-12 text-ink-dim">{statusText}</span>
							</CardHint>
							<footer className="mt-auto flex gap-2">
								{plan.mode === "memory" ? (
									<input
										className="scheduled-card-action text-ui-12"
										type="time"
										aria-label={t("memory.daily")}
										value={plan.rule.type === "daily" ? plan.rule.time : ""}
										onChange={(e) => {
											if (e.target.value)
												void changeMemory({ action: "time", time: e.target.value }).catch((error) =>
													pushToast("error", "scheduledTasks.commandFailed", String(error)),
												);
										}}
									/>
								) : (
									<CardHint label={chatReason} className="min-w-0 flex-1">
										<button
											type="button"
											className="scheduled-card-action scheduled-chat-action w-full text-ui-12"
											disabled={Boolean(reason)}
											aria-description={chatReason}
											onClick={(e) => target && onChat(plan.id, target, e.currentTarget)}
										>
											{t("scheduledTasks.chat")}
										</button>
									</CardHint>
								)}
								<button
									type="button"
									className="scheduled-card-action text-ui-12"
									onClick={(e) => onHistory(plan.id, e.currentTarget)}
								>
									{t("scheduledTasks.history")}
								</button>
							</footer>
						</article>
					);
				})}
			</div>
			{!cards.length && (
				<p className="mt-12 text-center text-ui-14 text-ink-dim">
					{t(query || filter !== "all" ? "scheduledTasks.noMatch" : "scheduledTasks.empty")}
				</p>
			)}
			{menu && options.length > 0 && (
				<ContextMenu
					anchor={menu.element.getBoundingClientRect()}
					items={options}
					keyboard
					onClose={() => setMenu(undefined)}
				/>
			)}
		</div>
	);
}

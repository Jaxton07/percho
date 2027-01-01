import { useLanguage, usePluginFeed } from "@percho/plugin-api";
import { memo, useEffect, useState } from "react";

const STALE_AFTER_MS = 30_000;
const copy = {
	zh: {
		title: "外部 Agent",
		loading: "正在读取数据源…",
		waiting: "等待数据",
		stale: "快照已过期",
		updated: "更新：",
		running: "正在运行",
		completed: "已完成",
		invalidFields: "快照字段不符合示例格式",
		undeclared: "未声明数据源",
		inactive: "数据源未启用",
		watchUnavailable: "数据监听暂不可用",
		subscriptionLimit: "数据订阅已达上限",
		readFailed: "无法读取数据文件",
		tooLarge: "数据文件过大",
		invalidJson: "数据文件不是受支持的 JSON 对象",
	},
	en: {
		title: "External agents",
		loading: "Reading feed…",
		waiting: "Waiting for data",
		stale: "Stale snapshot",
		updated: "Updated: ",
		running: "Running",
		completed: "Completed",
		invalidFields: "Snapshot fields do not match the example format",
		undeclared: "Feed not declared",
		inactive: "Feed is inactive",
		watchUnavailable: "Feed watcher is unavailable",
		subscriptionLimit: "Feed subscription limit reached",
		readFailed: "Could not read the data file",
		tooLarge: "Data file is too large",
		invalidJson: "Data file is not a supported JSON object",
	},
};

type Agent = { name: string; task: string; status: "running" | "completed" };

function parseAgents(data: Record<string, unknown>): Agent[] | null {
	const entries: unknown = data.agents;
	if (!Array.isArray(entries) || entries.length < 1 || entries.length > 8) return null;
	const agents: Agent[] = [];
	const names = new Set<string>();
	for (const entry of entries) {
		if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return null;
		const { name, task, status } = entry as Record<string, unknown>;
		if (typeof name !== "string" || name.length > 40 || !name.trim() || names.has(name)) return null;
		if (typeof task !== "string" || task.length > 160 || !task.trim()) return null;
		if (status !== "running" && status !== "completed") return null;
		names.add(name);
		agents.push({ name, task, status });
	}
	return agents;
}

function useStaleSnapshot(updatedAt: number | undefined) {
	const [expiredAt, setExpiredAt] = useState<number>();
	useEffect(() => {
		if (updatedAt === undefined) return;
		const deadline = updatedAt + STALE_AFTER_MS;
		let timer: ReturnType<typeof setTimeout>;
		function schedule() {
			const remaining = deadline - Date.now();
			if (remaining <= 0) setExpiredAt(updatedAt);
			else timer = setTimeout(schedule, Math.min(remaining, 2_147_483_647));
		}
		schedule();
		return () => clearTimeout(timer);
	}, [updatedAt]);

	// The first render of an old snapshot is already stale; the timer also expires it with no new feed event.
	return updatedAt !== undefined && (expiredAt === updatedAt || Date.now() - updatedAt >= STALE_AFTER_MS);
}

export const ExternalAgents = memo(function ExternalAgents() {
	const language = useLanguage();
	const t = copy[language];
	const snapshot = usePluginFeed("agents");
	const updatedAt = snapshot.status === "ready" ? snapshot.updatedAt : undefined;
	const stale = useStaleSnapshot(updatedAt);
	const agents = snapshot.status === "ready" ? parseAgents(snapshot.data) : null;
	const status =
		snapshot.status === "waiting" || snapshot.status === "loading"
			? t[snapshot.status]
			: snapshot.status === "ready"
				? !agents
					? t.invalidFields
					: stale
						? t.stale
						: null
				: t[snapshot.reason];
	const updated = updatedAt === undefined ? null : new Date(updatedAt);

	return (
		<section className="pointer-events-auto w-52 rounded-lg border border-border bg-surface px-2.5 py-1.5 text-ui-11 shadow-soft">
			<h3 className="font-medium text-ink">{t.title}</h3>
			{status && <p className="text-ink-dim">{status}</p>}
			{agents && (
				<ul className="space-y-1">
					{agents.map(({ name, task, status }) => (
						<li key={name}>
							<div className="flex items-center justify-between gap-2">
								<span className="truncate text-ink" title={name}>
									{name}
								</span>
								{!stale && (
									<span className={status === "running" ? "shrink-0 text-accent" : "shrink-0 text-ink-dim"}>
										{t[status]}
									</span>
								)}
							</div>
							<p className="truncate text-ink-2" title={task}>
								{task}
							</p>
						</li>
					))}
				</ul>
			)}
			{updated && (
				<p className="text-ink-dim">
					{t.updated}
					<time dateTime={updated.toISOString()}>
						{updated.toLocaleTimeString(language === "zh" ? "zh-CN" : "en", {
							hour: "numeric",
							minute: "2-digit",
							second: "2-digit",
						})}
					</time>
				</p>
			)}
		</section>
	);
});

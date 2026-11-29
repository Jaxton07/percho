import { environmentKey } from "@percho/shared";
import { useEffect, useState } from "react";
import { useT } from "../../i18n";
import { useChannelNavigation } from "../../stores/channel-navigation";
import { useUiPreferencesStore } from "../../stores/ui-preferences";
import { ChevronRightIcon } from "../icons";
import { SelectionMenu } from "../ui/SelectionMenu";
import { Tooltip } from "../ui/Tooltip";
import { ChannelBell } from "./ChannelBell";
import { type DirectoryFilter, useChannelDirectory } from "./use-channel-directory";

function activityTime(at: string): string {
	const date = new Date(at);
	if (Number.isNaN(date.getTime())) return "";
	return date.toDateString() === new Date().toDateString()
		? date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
		: date.toLocaleDateString(undefined, { month: "numeric", day: "numeric" });
}

/** Retained while the sidebar changes mode so filter and scroll position survive. */
export function ChannelDirectory({ onAvailability }: { onAvailability: (available: boolean) => void }) {
	const t = useT();
	const openChannel = useChannelNavigation((s) => s.openChannel);
	const selected = useChannelNavigation((s) => (s.content === "channel" ? s.target : null));
	const [filterAnchor, setFilterAnchor] = useState<HTMLElement | null>(null);
	const [hintKey, setHintKey] = useState<string | null>(null);
	const sidebarMode = useChannelNavigation((s) => s.sidebarMode);
	const collapsed = useUiPreferencesStore((s) => s.sidebarCollapsed);
	useEffect(() => {
		if (sidebarMode !== "channels" || collapsed) {
			setFilterAnchor(null);
			setHintKey(null);
		}
	}, [sidebarMode, collapsed]);
	const setSidebarMode = useChannelNavigation((s) => s.setSidebarMode);
	const [filter, setFilter] = useState<DirectoryFilter>("active");
	const { groups, more, retry } = useChannelDirectory(filter);
	useEffect(
		() => onAvailability(groups.some((group) => !group.offline && (group.enabled || !!group.error))),
		[groups, onAvailability],
	);
	return (
		<div className="flex min-h-0 flex-1 flex-col px-2.5 pt-2.5">
			<button
				type="button"
				className="h-9 rounded-lg px-2 text-left text-ui-14 text-ink-2 hover:bg-hover"
				onClick={() => setSidebarMode("sessions")}
			>
				← {t("channels.back")}
			</button>
			<div className="flex items-center justify-between px-2 py-3">
				<span className="text-ui-13 font-medium text-ink-2">{t("channels.title")}</span>
				<button
					type="button"
					aria-label={t("channels.filter")}
					aria-haspopup="listbox"
					aria-expanded={!!filterAnchor}
					className="flex items-center gap-1 rounded-md px-2 py-1 text-ui-12 text-ink-2 hover:bg-hover"
					onClick={(event) => setFilterAnchor(filterAnchor ? null : event.currentTarget)}
				>
					{t(`channels.${filter}`)}
					<ChevronRightIcon size={12} className="shrink-0" />
				</button>
				{filterAnchor && (
					<SelectionMenu
						anchor={filterAnchor}
						label={t("channels.filter")}
						options={(["active", "archived", "all"] as const).map((value) => ({
							value,
							label: t(`channels.${value}`),
						}))}
						value={filter}
						onSelect={(value) => setFilter(value as DirectoryFilter)}
						onClose={() => setFilterAnchor(null)}
					/>
				)}
			</div>
			<div className="min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto pb-4 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
				{groups.map((group) => (
					<section key={environmentKey(group.environment)} className="mb-3">
						<div className="px-2 py-1 text-ui-11 text-ink-faint">
							{group.environment.kind === "local" ? t("channels.local") : environmentKey(group.environment)}
						</div>
						{group.error && (
							<div className="px-2 text-ui-12 text-ink-faint">
								{t("channels.error")}: {group.error}{" "}
								{!group.offline && (
									<button type="button" className="rounded hover:bg-hover" onClick={() => retry(group)}>
										{t("remote.ux.retry")}
									</button>
								)}
							</div>
						)}
						{!group.enabled && !group.error && (
							<p className="px-2 text-ui-12 text-ink-faint">{t("channels.disabled")}</p>
						)}
						{group.enabled &&
							!group.offline &&
							group.loaded &&
							!group.error &&
							group.entries.length === 0 && (
								<p className="px-2 text-ui-12 text-ink-faint">{t("channels.empty")}</p>
							)}
						{group.entries.map((entry) => {
							const active =
								selected &&
								environmentKey(selected.environment) === environmentKey(group.environment) &&
								selected.databaseId === entry.databaseId &&
								selected.projectRoot === entry.projectRoot &&
								selected.topic === entry.topic;
							const project =
								entry.projectRoot
									.replace(/[\\/]+$/, "")
									.split(/[\\/]/)
									.pop() || entry.projectRoot;
							const key = JSON.stringify([
								environmentKey(group.environment),
								entry.databaseId,
								entry.projectRoot,
								entry.topic,
							]);
							return (
								<Tooltip
									key={key}
									open={hintKey === key}
									label={`#${entry.topic} · ${entry.projectRoot} · ${environmentKey(group.environment)}${entry.lastMessageAt ? `\n${new Date(entry.lastMessageAt).toLocaleString()}` : ""}`}
									align="start"
									multiline
									className="w-full min-w-0"
								>
									<button
										type="button"
										aria-current={active ? "true" : undefined}
										onMouseEnter={() => setHintKey(key)}
										onMouseLeave={() => setHintKey(null)}
										onFocus={() => setHintKey(key)}
										onBlur={() => setHintKey(null)}
										className={`w-full rounded-lg px-2 py-2 text-left hover:bg-hover ${active ? "bg-hover" : ""}`}
										onClick={() =>
											openChannel({
												environment: group.environment,
												databaseId: entry.databaseId,
												projectRoot: entry.projectRoot,
												topic: entry.topic,
											})
										}
									>
										<div className="flex items-center gap-2 text-ui-13 text-ink-2">
											<ChannelBell />
											<span className="min-w-0 flex-1 truncate">{entry.topic}</span>
											{entry.lastMessageAt && (
												<time dateTime={entry.lastMessageAt} className="shrink-0 text-ui-11 text-ink-faint">
													<span aria-hidden="true">{activityTime(entry.lastMessageAt)}</span>
													<span className="sr-only">{new Date(entry.lastMessageAt).toLocaleString()}</span>
												</time>
											)}
										</div>
										<div className="truncate pl-6 text-ui-11 text-ink-faint">
											{t("channels.project")} · {project} ·{" "}
											{t("channels.subscribers", { count: entry.subscriberCount })}
										</div>
									</button>
								</Tooltip>
							);
						})}
						{group.cursor && !group.offline && group.enabled && (
							<button
								type="button"
								className="px-2 text-ui-12 text-ink-faint"
								onClick={() => void more(group)}
							>
								{t("channels.more")}
							</button>
						)}
					</section>
				))}
			</div>
		</div>
	);
}

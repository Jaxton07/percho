import { type EnvironmentRef, environmentKey, LOCAL_ENVIRONMENT, sameEnvironment } from "@percho/shared";
import { useEffect, useState } from "react";
import { useT } from "../../i18n";
import { environmentLabel } from "../../lib/environment-label";
import { useDelayedCatalogActivity } from "../../lib/use-delayed-catalog-activity";
import { useChannelNavigation } from "../../stores/channel-navigation";
import { useRemoteConnectionStore } from "../../stores/remote-connection";
import { useUiPreferencesStore } from "../../stores/ui-preferences";
import { ChevronRightIcon, InfoIcon, WarningIcon } from "../icons";
import { RemoteCloudIcon } from "../remote/RemoteCloudIcon";
import { SidebarStatusIndicator } from "../sidebar/SidebarStatusIndicator";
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
	const [environmentAnchor, setEnvironmentAnchor] = useState<HTMLElement | null>(null);
	const [environment, setEnvironment] = useState<EnvironmentRef>(LOCAL_ENVIRONMENT);
	const records = useRemoteConnectionStore((state) => state.catalog.records);
	const status = useRemoteConnectionStore((state) => state.status);
	const connectionPanelOpen = useRemoteConnectionStore((state) => state.open);
	const label = (ref: EnvironmentRef) =>
		environmentLabel(ref, records, t("channels.local"), t("remote.unavailableEnvironment"));
	const online = (ref: EnvironmentRef) =>
		ref.kind === "local" ||
		(status.state === "connected" && !!status.environment && sameEnvironment(ref, status.environment));
	const environments: EnvironmentRef[] = [
		LOCAL_ENVIRONMENT,
		...records.flatMap((record): EnvironmentRef[] =>
			record.binding
				? [{ kind: "ssh", connectionId: record.connectionId, environmentId: record.binding.environmentId }]
				: [],
		),
	];
	const available = environments.some((ref) => sameEnvironment(ref, environment));
	if (!available) environments.push(environment);
	const [hintKey, setHintKey] = useState<string | null>(null);
	const sidebarMode = useChannelNavigation((s) => s.sidebarMode);
	const collapsed = useUiPreferencesStore((s) => s.sidebarCollapsed);
	useEffect(() => {
		const close = () => {
			setFilterAnchor(null);
			setEnvironmentAnchor(null);
			setHintKey(null);
		};
		if (sidebarMode !== "channels" || collapsed) close();
		const visibility = () => {
			if (document.hidden) close();
		};
		document.addEventListener("visibilitychange", visibility);
		return () => document.removeEventListener("visibilitychange", visibility);
	}, [sidebarMode, collapsed]);
	const setSidebarMode = useChannelNavigation((s) => s.setSidebarMode);
	const [filter, setFilter] = useState<DirectoryFilter>("active");
	const { groups, more, retry } = useChannelDirectory(filter, environment);
	const group = groups.find((item) => sameEnvironment(item.environment, environment));
	const offline = !available || !online(environment);
	const cached = !!group?.entries.length;
	const delayedProgress = useDelayedCatalogActivity(group?.loadingStartedAt);
	const feedback = offline
		? "offline"
		: group?.error
			? cached
				? "stale"
				: "readFailed"
			: group && (group.loading || group.retrying) && cached && delayedProgress
				? "loading"
				: null;
	const feedbackTitle = feedback ? t(`sidebarFeedback.${feedback}Title`) : "";
	const setRemoteOpen = useRemoteConnectionStore((state) => state.setOpen);
	useEffect(
		() =>
			onAvailability(
				records.some((record) => !!record.binding) ||
					groups.some((group) => !group.offline && (group.enabled || !!group.error)),
			),
		[groups, records, onAvailability],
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
			<div className="flex min-w-0 items-center gap-1 px-2 py-3">
				<span className="shrink-0 text-ui-13 font-medium text-ink-2">{t("channels.title")}</span>
				{feedback && (
					<SidebarStatusIndicator
						icon={
							environment.kind === "ssh" ? (
								<RemoteCloudIcon state={feedback === "readFailed" ? "error" : feedback} />
							) : feedback === "loading" ? (
								<InfoIcon className="text-ink-faint" />
							) : (
								<WarningIcon className={feedback === "stale" ? "text-warn" : "text-err"} />
							)
						}
						key={`${environmentKey(environment)}:${filter}`}
						label={`${label(environment)} · ${feedbackTitle}`}
						title={feedbackTitle}
						context={label(environment)}
						description={t(`sidebarFeedback.${feedback}Description`)}
						details={group?.error}
						action={
							offline && environment.kind === "ssh"
								? { label: t("remote.ux.details"), onClick: () => setRemoteOpen(true, environment) }
								: group?.error && group
									? {
											label: t("remote.ux.retry"),
											onClick: () => retry(group),
											disabled: group.retrying || group.loading,
										}
									: undefined
						}
						active={sidebarMode === "channels" && !collapsed && !connectionPanelOpen}
					/>
				)}
				<div className="flex min-w-0 flex-1 items-center justify-end gap-0.5">
					<Tooltip
						open={!environmentAnchor && hintKey === "environment"}
						label={label(environment)}
						align="end"
						className="min-w-0"
					>
						<button
							type="button"
							aria-label={t("channels.environment")}
							aria-haspopup="listbox"
							aria-expanded={!!environmentAnchor}
							className="flex min-w-0 items-center gap-1 rounded-full px-2.5 py-1 text-ui-12 text-ink-2 hover:bg-hover"
							onMouseEnter={() => setHintKey("environment")}
							onMouseLeave={() => setHintKey(null)}
							onFocus={() => setHintKey("environment")}
							onBlur={() => setHintKey(null)}
							onClick={(event) => {
								setEnvironmentAnchor(environmentAnchor ? null : event.currentTarget);
								setFilterAnchor(null);
								setHintKey(null);
							}}
						>
							<span className="truncate">{label(environment)}</span>
							<ChevronRightIcon size={12} className="shrink-0" />
						</button>
					</Tooltip>
					{environmentAnchor && (
						<SelectionMenu
							anchor={environmentAnchor}
							label={t("channels.environment")}
							options={environments.map((ref) => ({
								value: environmentKey(ref),
								label: label(ref),
								description: online(ref) ? undefined : t("remote.disconnected"),
							}))}
							value={environmentKey(environment)}
							onSelect={(value) => {
								const next = environments.find((ref) => environmentKey(ref) === value);
								if (next) setEnvironment(next);
								setHintKey(null);
							}}
							onClose={() => setEnvironmentAnchor(null)}
						/>
					)}
					<button
						type="button"
						aria-label={t("channels.filter")}
						aria-haspopup="listbox"
						aria-expanded={!!filterAnchor}
						className="flex shrink-0 items-center gap-1 rounded-full px-2.5 py-1 text-ui-12 text-ink-2 hover:bg-hover"
						onClick={(event) => {
							setFilterAnchor(filterAnchor ? null : event.currentTarget);
							setEnvironmentAnchor(null);
							setHintKey(null);
						}}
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
			</div>
			<div className="min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto pb-4 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
				{offline && !cached && (
					<p className="px-2 text-ui-12 text-ink-faint">
						{available
							? `${label(environment)}: ${t("channels.offline")}`
							: t("remote.unavailableEnvironment")}
					</p>
				)}
				{available &&
					online(environment) &&
					!groups.some((group) => sameEnvironment(group.environment, environment)) && (
						<p className="px-2 text-ui-12 text-ink-faint">{t("channels.loadingDirectory")}</p>
					)}
				{(cached || (available && online(environment))) &&
					groups
						.filter((group) => sameEnvironment(group.environment, environment))
						.map((group) => (
							<section key={environmentKey(group.environment)} className="mb-3">
								{group.error && !group.entries.length && (
									<p className="px-2 text-ui-12 text-ink-faint">{t("sidebarFeedback.readFailedTitle")}</p>
								)}
								{!offline &&
									!cached &&
									!group.error &&
									(!group.configured || (group.enabled && !group.loaded)) && (
										<p className="px-2 text-ui-12 text-ink-faint">{t("channels.loadingDirectory")}</p>
									)}
								{group.configured && !group.enabled && !group.error && (
									<p className="px-2 text-ui-12 text-ink-faint">{t("channels.disabled")}</p>
								)}
								{group.enabled &&
									!group.offline &&
									group.loaded &&
									!group.error &&
									!group.loading &&
									group.entries.length === 0 && (
										<p className="px-2 text-ui-12 text-ink-faint">
											{t(
												filter === "active"
													? "channels.emptyActive"
													: filter === "archived"
														? "channels.emptyArchived"
														: "channels.emptyAll",
											)}
										</p>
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
											label={`#${entry.topic} · ${entry.projectRoot} · ${label(group.environment)}${entry.lastMessageAt ? `\n${new Date(entry.lastMessageAt).toLocaleString()}` : ""}`}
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
														<time
															dateTime={entry.lastMessageAt}
															className="shrink-0 text-ui-11 text-ink-faint"
														>
															<span aria-hidden="true">{activityTime(entry.lastMessageAt)}</span>
															<span className="sr-only">
																{new Date(entry.lastMessageAt).toLocaleString()}
															</span>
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

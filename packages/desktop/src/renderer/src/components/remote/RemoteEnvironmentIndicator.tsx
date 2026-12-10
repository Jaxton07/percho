import { type EnvironmentRef, isRemoteConnectionBusy, sameEnvironment } from "@percho/shared";
import { useState } from "react";
import { useT } from "../../i18n";
import { useDelayedCatalogActivity } from "../../lib/use-delayed-catalog-activity";
import { useChannelNavigation } from "../../stores/channel-navigation";
import { useRemoteConnectionStore } from "../../stores/remote-connection";
import { useLocalSettingsStore } from "../../stores/settings";
import { useUiPreferencesStore } from "../../stores/ui-preferences";
import type { SidebarSessionPaging } from "../sidebar/SidebarSessionList";
import { SidebarStatusIndicator } from "../sidebar/SidebarStatusIndicator";
import { Tooltip } from "../ui/Tooltip";
import { RemoteCloudIcon, type RemoteCloudState } from "./RemoteCloudIcon";

/** 远端归属不会随断线消失；侧栏仅在非正常状态提供目录详情，不跳转设置。 */
export function RemoteEnvironmentIndicator({
	environment,
	directory,
	projectLabel,
}: {
	environment: EnvironmentRef;
	directory?: SidebarSessionPaging;
	projectLabel?: string;
}) {
	const t = useT();
	const status = useRemoteConnectionStore((state) => state.status);
	const connectionPanelOpen = useLocalSettingsStore((state) => state.open && state.category === "remote");
	const records = useRemoteConnectionStore((state) => state.catalog.records);
	const sidebarMode = useChannelNavigation((state) => state.sidebarMode);
	const collapsed = useUiPreferencesStore((state) => state.sidebarCollapsed);
	const [hint, setHint] = useState(false);
	// 扫描快照属于环境，不能把它当作这个项目正在请求的证据。
	const progressStart = directory?.loading ? directory.loadingStartedAt : undefined;
	const delayedProgress = useDelayedCatalogActivity(progressStart);
	if (environment.kind !== "ssh") return null;
	const record = records.find(
		(item) =>
			item.connectionId === environment.connectionId &&
			item.binding?.environmentId === environment.environmentId,
	);
	const current = !!status.environment && sameEnvironment(status.environment, environment);
	const known = !!record || current;
	const online = status.state === "connected" && current;
	const alias = record?.alias ?? (current ? status.alias : undefined);
	const updating =
		known && status.connectionId === environment.connectionId && isRemoteConnectionBusy(status);
	const failure = known ? status.failures?.[environment.connectionId] : undefined;
	const failed =
		!!failure || (known && status.connectionId === environment.connectionId && status.state === "error");
	let cloud: RemoteCloudState = updating ? "loading" : failed ? "error" : online ? "connected" : "offline";
	let title = updating
		? status.phase
			? t(`remote.phase.${status.phase}`)
			: t("remote.connecting")
		: failed
			? t("remote.error")
			: online
				? t("remote.connected")
				: t("remote.disconnected");
	let description = online
		? t("sidebarFeedback.connectedDescription")
		: t("sidebarFeedback.offlineDescription");
	const reasons = directory?.diagnostics?.reasons;
	const details = [
		failure?.error ?? (known && status.connectionId === environment.connectionId ? status.error : undefined),
		directory?.error,
		reasons?.discovery ? t("sidebar.catalogReasonDiscovery") : "",
		reasons?.unreadable ? t("sidebar.catalogReasonUnreadable") : "",
		reasons?.invalid ? t("sidebar.catalogReasonInvalid") : "",
	]
		.filter(Boolean)
		.join("\n");
	let action: { label: string; onClick: () => void; disabled?: boolean } | undefined;
	if (directory && online) {
		const issues = (directory.diagnostics?.errors ?? 0) > 0;
		const unconfirmed = directory.hasSnapshot === false;
		if (directory.error || issues || directory.partial || delayedProgress || unconfirmed) {
			cloud = directory.error ? (directory.hasContent ? "stale" : "error") : "stale";
			title = directory.error
				? t(directory.hasContent ? "sidebarFeedback.staleTitle" : "sidebarFeedback.readFailedTitle")
				: t("sidebarFeedback.partialTitle");
			description = directory.error
				? t(
						directory.hasContent
							? "sidebarFeedback.staleDescription"
							: "sidebarFeedback.readFailedDescription",
					)
				: t("sidebarFeedback.partialDescription");
			if (unconfirmed && !directory.error && !issues) {
				title = t("sidebarFeedback.unconfirmedTitle");
				description = t("sidebarFeedback.unconfirmedDescription");
			}
			if (delayedProgress) {
				cloud = "loading";
				title = t("sidebarFeedback.loadingTitle");
				description = t("sidebarFeedback.loadingDescription");
			}
			action = { label: t("sidebarFeedback.retry"), onClick: directory.onRetry, disabled: directory.loading };
		}
	}
	const label = [projectLabel, t("remote.label"), alias ?? t("remote.unavailableProject"), title]
		.filter(Boolean)
		.join(" · ");
	const color = cloud === "error" ? "text-err" : cloud === "stale" ? "text-warn" : "text-ink-faint";
	if (directory && cloud !== "connected") {
		return (
			<span data-remote-indicator className={`inline-flex shrink-0 ${color}`}>
				<SidebarStatusIndicator
					icon={<RemoteCloudIcon state={cloud} />}
					label={label}
					title={projectLabel ? `${projectLabel} · ${title}` : title}
					context={alias}
					description={description}
					details={details}
					action={action}
					active={sidebarMode === "sessions" && !collapsed && !connectionPanelOpen}
				/>
			</span>
		);
	}
	return (
		<Tooltip label={label} open={hint} align="end">
			<span
				role="img"
				aria-label={label}
				data-remote-indicator
				className={`inline-flex shrink-0 items-center ${directory ? "size-6 justify-center" : ""} ${color}`}
				onMouseEnter={() => setHint(true)}
				onMouseLeave={() => setHint(false)}
				onFocus={() => setHint(true)}
				onBlur={() => setHint(false)}
			>
				<RemoteCloudIcon state={cloud} size={directory ? 16 : 13} />
			</span>
		</Tooltip>
	);
}

import type { EnvironmentRef } from "@percho/shared";
import { useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { useT } from "../../i18n";
import { useDelayedCatalogActivity } from "../../lib/use-delayed-catalog-activity";
import { useChannelNavigation } from "../../stores/channel-navigation";
import { statusForEnvironment, useRemoteConnectionStore } from "../../stores/remote-connection";
import { useLocalSettingsStore } from "../../stores/settings";
import { pushToast } from "../../stores/toasts";
import { useUiPreferencesStore } from "../../stores/ui-preferences";
import type { SidebarSessionPaging } from "../sidebar/SidebarSessionList";
import { SidebarStatusIndicator } from "../sidebar/SidebarStatusIndicator";
import { Tooltip } from "../ui/Tooltip";
import { RemoteCloudIcon, type RemoteCloudState } from "./RemoteCloudIcon";
import { remoteAvailability } from "./remote-availability";

/** 远端归属不会随断线消失；目录重读与 SSH 重新连接是不同操作。 */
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
	const store = useRemoteConnectionStore(
		useShallow(({ status, sessionRecovery, sessionRecoveries, catalog }) => ({
			status,
			sessionRecovery,
			sessionRecoveries,
			records: catalog.records,
		})),
	);
	const connectionPanelOpen = useLocalSettingsStore((state) => state.open && state.category === "remote");
	const { records } = store;
	const sidebarMode = useChannelNavigation((state) => state.sidebarMode);
	const collapsed = useUiPreferencesStore((state) => state.sidebarCollapsed);
	const [hint, setHint] = useState(false);
	const connecting = useRef(false);
	const [starting, setStarting] = useState(false);
	// 扫描快照属于环境，不能把它当作这个项目正在请求的证据。
	const progressStart = directory?.loading ? directory.loadingStartedAt : undefined;
	const delayedProgress = useDelayedCatalogActivity(progressStart);
	if (environment.kind !== "ssh") return null;
	const boundRecord = (items: typeof records) =>
		items.find(
			(item) =>
				item.connectionId === environment.connectionId &&
				item.binding?.environmentId === environment.environmentId,
		);
	const record = boundRecord(records);
	const current = statusForEnvironment(store.status, environment);
	const alias = record?.alias ?? (current.environment ? current.alias : undefined);
	const availability = remoteAvailability(
		store,
		record || current.environment ? environment.connectionId : undefined,
		environment,
	);
	const { online } = availability;
	let cloud = availability.cloud;
	let title = t(availability.label);
	let description = [t(availability.description), availability.dnsHint && t("remote.availability.dnsHint")]
		.filter(Boolean)
		.join("\n");
	const reasons = directory?.diagnostics?.reasons;
	const details = [
		directory?.error,
		reasons?.discovery ? t("sidebar.catalogReasonDiscovery") : "",
		reasons?.unreadable ? t("sidebar.catalogReasonUnreadable") : "",
		reasons?.invalid ? t("sidebar.catalogReasonInvalid") : "",
	]
		.filter(Boolean)
		.join("\n");
	let action: { label: string; onClick: () => void; disabled?: boolean } | undefined;
	if (directory && record && availability.status?.targetConfirmation) {
		action = {
			label: t("remote.ux.details"),
			onClick: () => useLocalSettingsStore.getState().openRemoteManagement(environment),
		};
	} else if (
		directory &&
		record &&
		cloud === "offline" &&
		availability.failure?.errorKind === "network" &&
		!availability.online &&
		!availability.pending
	) {
		action = {
			label: t("remote.ux.reconnect"),
			disabled: starting,
			onClick: async () => {
				const latest = useRemoteConnectionStore.getState();
				const target = remoteAvailability(latest, record.connectionId, environment);
				if (
					connecting.current ||
					!boundRecord(latest.catalog.records) ||
					target.online ||
					target.pending ||
					target.failure?.errorKind !== "network"
				)
					return;
				try {
					connecting.current = true;
					setStarting(true);
					await latest.connect(record.connectionId);
				} catch {
					// A failed attempt already publishes its status; only a rejected command needs another notice.
					const after = remoteAvailability(
						useRemoteConnectionStore.getState(),
						record.connectionId,
						environment,
					);
					if (after.status?.revision === target.status?.revision) pushToast("warning", "remote.error");
				} finally {
					connecting.current = false;
					setStarting(false);
				}
			},
		};
	} else if (directory && online) {
		const issues = (directory.diagnostics?.errors ?? 0) > 0;
		const unconfirmed = directory.hasSnapshot === false;
		if (directory.error || issues || directory.partial || delayedProgress || unconfirmed) {
			let directoryCloud: RemoteCloudState = directory.error && !directory.hasContent ? "error" : "stale";
			let directoryTitle = directory.error
				? t(directory.hasContent ? "sidebarFeedback.staleTitle" : "sidebarFeedback.readFailedTitle")
				: t("sidebarFeedback.partialTitle");
			let directoryDescription = directory.error
				? t(
						directory.hasContent
							? "sidebarFeedback.staleDescription"
							: "sidebarFeedback.readFailedDescription",
					)
				: t("sidebarFeedback.partialDescription");
			if (unconfirmed && !directory.error && !issues) {
				directoryTitle = t("sidebarFeedback.unconfirmedTitle");
				directoryDescription = t("sidebarFeedback.unconfirmedDescription");
			}
			if (delayedProgress) {
				directoryCloud = "loading";
				directoryTitle = t("sidebarFeedback.loadingTitle");
				directoryDescription = t("sidebarFeedback.loadingDescription");
			}
			if (availability.cloud === "connected") {
				cloud = directoryCloud;
				title = directoryTitle;
				description = directoryDescription;
			} else {
				description = `${description}\n${directoryDescription}`;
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

import type { EnvironmentRef } from "@percho/shared";
import { type RefObject, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useT } from "../../i18n";
import { useProjectsStore } from "../../stores/projects";
import {
	connectedRemoteStatuses,
	type RemoteProjectEntry,
	statusForEnvironment,
	useRemoteConnectionStore,
} from "../../stores/remote-connection";
import { useLocalSettingsStore } from "../../stores/settings";
import { RemoteModal } from "../remote/RemoteModal";
import { RemoteProjectPicker } from "../remote/RemoteProjectPicker";
import { Button } from "../ui/Button";

export function AddProjectDialog({
	onClose,
	onLocalProject,
	returnFocusRef,
}: {
	onClose: () => void;
	onLocalProject?: () => Promise<void>;
	returnFocusRef: RefObject<HTMLElement | null>;
}) {
	const t = useT();
	const store = useRemoteConnectionStore();
	const [remoteEntry, setRemoteEntry] = useState<RemoteProjectEntry>();
	const [choosingHost, setChoosingHost] = useState(false);
	const [hostUnavailable, setHostUnavailable] = useState(false);
	useEffect(() => () => remoteEntry?.cancelValidation(), [remoteEntry]);

	const openHost = (environment: Extract<EnvironmentRef, { kind: "ssh" }>) => {
		const latest = useRemoteConnectionStore.getState();
		if (statusForEnvironment(latest.status, environment)?.state === "connected") {
			try {
				setRemoteEntry(latest.beginProjectEntry(environment.connectionId));
				return;
			} catch {
				// The chosen attachment may have disappeared before the entry was captured.
			}
		}
		setHostUnavailable(true);
		setChoosingHost(true);
	};

	if (remoteEntry)
		return <RemoteProjectPicker entry={remoteEntry} onClose={onClose} returnFocusRef={returnFocusRef} />;
	if (choosingHost) {
		const hosts = connectedRemoteStatuses(store.status);
		return (
			<RemoteModal
				title={t("remote.directory.chooseHost")}
				onClose={onClose}
				returnFocusRef={returnFocusRef}
				footer={<Button onClick={onClose}>{t("common.cancel")}</Button>}
			>
				<div className="mt-3 flex flex-col gap-2">
					{hosts.map(
						({ environment, alias }) =>
							environment && (
								<Button key={environment.connectionId} onClick={() => openHost(environment)}>
									{alias ??
										store.catalog.records.find((record) => record.connectionId === environment.connectionId)
											?.alias ??
										environment.connectionId}
								</Button>
							),
					)}
					{(hostUnavailable || hosts.length === 0) && (
						<p role="alert">{t("remote.unavailableEnvironment")}</p>
					)}
				</div>
			</RemoteModal>
		);
	}
	return createPortal(
		<div
			role="dialog"
			aria-modal
			aria-label={t("sidebar.addProject")}
			className="fixed inset-0 z-40 flex items-center justify-center bg-ink/20"
		>
			<div className="w-[360px] max-w-[calc(100vw-32px)] rounded-xl bg-surface p-5 shadow-dialog">
				<h2 className="text-ui-14 font-semibold text-ink">{t("sidebar.addProject")}</h2>
				<p className="mt-2 text-ui-12 text-ink-faint">{t("remote.projectLocationHint")}</p>
				<div className="mt-4 flex justify-end gap-2">
					<Button onClick={onClose}>{t("common.cancel")}</Button>
					<Button
						onClick={() => {
							onClose();
							void (onLocalProject ? onLocalProject() : useProjectsStore.getState().addProject());
						}}
					>
						{t("remote.localProject")}
					</Button>
					<Button
						onClick={() => {
							const hosts = connectedRemoteStatuses(useRemoteConnectionStore.getState().status);
							if (hosts.length > 1) setChoosingHost(true);
							else if (hosts[0]?.environment) openHost(hosts[0].environment);
							else {
								onClose();
								useLocalSettingsStore.getState().openRemoteManagement();
							}
						}}
					>
						{t("remote.remoteProject")}
					</Button>
				</div>
			</div>
		</div>,
		document.body,
	);
}

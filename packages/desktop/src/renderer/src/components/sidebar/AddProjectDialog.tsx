import { type RefObject, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useT } from "../../i18n";
import { useProjectsStore } from "../../stores/projects";
import { type RemoteProjectEntry, useRemoteConnectionStore } from "../../stores/remote-connection";
import { useLocalSettingsStore } from "../../stores/settings";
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
	const [remoteEntry, setRemoteEntry] = useState<RemoteProjectEntry>();
	useEffect(() => () => remoteEntry?.cancelValidation(), [remoteEntry]);

	if (remoteEntry)
		return <RemoteProjectPicker entry={remoteEntry} onClose={onClose} returnFocusRef={returnFocusRef} />;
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
							const remote = useRemoteConnectionStore.getState();
							if (remote.status.state === "connected" && remote.status.environment) {
								setRemoteEntry(remote.beginProjectEntry());
							} else {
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

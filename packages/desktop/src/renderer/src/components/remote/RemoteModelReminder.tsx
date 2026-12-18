import { type EnvironmentRef, sameEnvironment } from "@percho/shared";
import { useEffect, useState } from "react";
import { useStore } from "zustand";
import { useT } from "../../i18n";
import { statusForEnvironment } from "../../lib/remote-connection-status";
import { useRemoteConnectionStore } from "../../stores/remote-connection";
import { getSettingsStore } from "../../stores/settings";
import "./remote-model-reminder.css";

type ReminderTarget = {
	environment: Extract<EnvironmentRef, { kind: "ssh" }>;
	epoch: string;
	generation: number;
	instanceId: string | undefined;
};

function isCurrent({ environment, epoch, generation, instanceId }: ReminderTarget) {
	const state = useRemoteConnectionStore.getState();
	const status = statusForEnvironment(state.status, environment);
	const { catalog } = state;
	return (
		status.state === "connected" &&
		status.epoch === epoch &&
		status.generation === generation &&
		status.instanceId === instanceId &&
		status.connectionId === environment.connectionId &&
		!!status.environment &&
		sameEnvironment(status.environment, environment) &&
		catalog.records.some(
			(record) =>
				record.connectionId === environment.connectionId &&
				record.binding?.environmentId === environment.environmentId,
		)
	);
}

export function RemoteModelReminder({
	environment,
	epoch,
	generation,
	instanceId,
	onOpen,
	onUnavailable,
}: ReminderTarget & {
	onOpen: (environment: EnvironmentRef) => void;
	onUnavailable: () => void;
}) {
	const t = useT();
	const [resultVersion, setResultVersion] = useState<number | null>(null);
	const [missing, setMissing] = useState(false);
	const { connectionId, environmentId } = environment;
	const store = getSettingsStore(environment);
	const mutationVersion = useStore(store, (state) => state.catalogMutationVersion);
	useEffect(() => {
		const target = { kind: "ssh" as const, connectionId, environmentId };
		let live = true;
		setMissing(false);
		void (async () => {
			try {
				const result = await store.getState().checkModelCatalog();
				if (
					live &&
					isCurrent({ environment: target, epoch, generation, instanceId }) &&
					store.getState().catalogMutationVersion === mutationVersion &&
					result
				) {
					setMissing(
						!result.diagnostic &&
							Array.isArray(result.providers) &&
							!result.providers.some((provider) => provider.configured && provider.models.length > 0),
					);
					setResultVersion(mutationVersion);
				}
			} catch {
				/* A failed or unreliable read is not evidence of missing configuration. */
			}
		})();
		return () => {
			live = false;
		};
	}, [connectionId, environmentId, epoch, generation, instanceId, mutationVersion, store]);
	if (!missing || resultVersion !== mutationVersion) return null;
	return (
		<button
			type="button"
			className="remote-model-reminder"
			aria-label={t("remote.ux.modelSetupReminder")}
			onClick={() => {
				if (!isCurrent({ environment, epoch, generation, instanceId })) {
					onUnavailable();
					return;
				}
				onOpen(environment);
			}}
		>
			<span className="remote-model-reminder-full">{t("remote.ux.modelSetupReminder")}</span>
			<span className="remote-model-reminder-short" aria-hidden="true">
				{t("remote.ux.modelSetupShort")}
			</span>
		</button>
	);
}

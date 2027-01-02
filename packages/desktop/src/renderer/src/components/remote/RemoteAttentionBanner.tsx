import { CloseIcon, ServerIcon, WarningIcon } from "@icons";
import { type EnvironmentRef, environmentEntityRef, type RemoteConnectionStatus } from "@percho/shared";
import { useState } from "react";
import { createPortal } from "react-dom";
import { useShallow } from "zustand/react/shallow";
import { getExecutionApi } from "../../environment-api";
import { useT } from "../../i18n";
import { selectActiveCwd } from "../../lib/active-cwd";
import { displayPath } from "../../lib/path-display";
import { statusForEnvironment } from "../../lib/remote-connection-status";
import { useInteractionStore } from "../../stores/interactions";
import { recoveryForEnvironment, useRemoteConnectionStore } from "../../stores/remote-connection";
import {
	claimActivation,
	currentUserIntentToken,
	isLatestActivation,
	isLatestUserIntent,
	noteUserIntent,
} from "../../stores/session-navigation";
import { useSessionsStore } from "../../stores/sessions";
import { pushToast } from "../../stores/toasts";
import { useTranscriptStore } from "../../stores/transcript";
import { InteractionDock } from "../session/InteractionDock";

function available(
	state: Parameters<typeof recoveryForEnvironment>[0],
	environment: EnvironmentRef,
): boolean {
	if (environment.kind !== "ssh" || statusForEnvironment(state.status, environment).state !== "connected")
		return false;
	const recovery = recoveryForEnvironment(state, environment);
	return !recovery || recovery.state === "ready";
}

function sameAttachment(original: RemoteConnectionStatus, next: RemoteConnectionStatus) {
	return (
		next.state === "connected" &&
		next.epoch === original.epoch &&
		next.generation === original.generation &&
		next.instanceId === original.instanceId
	);
}

/** Passive source notice. It never focuses a control or switches projects on arrival. */
export function RemoteAttentionBanner() {
	const t = useT(),
		active = useSessionsStore((state) => state.activeSessionId),
		cwd = useSessionsStore(selectActiveCwd);
	const remote = useRemoteConnectionStore(
		useShallow(({ status, sessionRecovery, sessionRecoveries }) => ({
			status,
			sessionRecovery,
			sessionRecoveries,
		})),
	);
	const { status } = remote;
	const [dialog, setDialog] = useState<{ sessionId: string; attachment: RemoteConnectionStatus } | null>(
		null,
	);
	const dialogSession =
		dialog &&
		sameAttachment(
			dialog.attachment,
			statusForEnvironment(status, environmentEntityRef(dialog.sessionId).environment),
		)
			? dialog.sessionId
			: null;
	const selectedTrust = useInteractionStore((state) => state.selectedTrustId);
	const trust = useInteractionStore((state) =>
		state.trustRequests.find(
			(request) =>
				available(remote, environmentEntityRef(request.id).environment) &&
				request.id !== selectedTrust &&
				request.cwd !== state.foregroundTrustTarget?.cwd &&
				(request.cwd !== cwd || state.projectTrustRequestIds.has(request.id)),
		),
	);
	const pending = useTranscriptStore((state) => {
		const dialog = dialogSession && state.bySession[dialogSession];
		if (
			dialogSession &&
			dialog &&
			dialog.pendingDialogs.length &&
			available(remote, environmentEntityRef(dialogSession).environment)
		)
			return dialogSession;
		for (const [id, entry] of Object.entries(state.bySession))
			if (
				id !== active &&
				(entry.pendingPermissions.length || entry.pendingDialogs.length) &&
				available(remote, environmentEntityRef(id).environment)
			)
				return id;
		return null;
	});
	const meta = useSessionsStore((state) => state.sessions.find((session) => session.sessionId === pending));
	const pendingDialog = useTranscriptStore((state) =>
		pending ? state.bySession[pending]?.pendingDialogs[0] : undefined,
	);
	const [working, setWorking] = useState(false);
	if (!trust && !pending) return null;
	const owner = pending && dialogSession === pending ? pending : (trust?.id ?? pending);
	const alias = owner
		? statusForEnvironment(status, environmentEntityRef(owner).environment).alias
		: undefined;
	const source =
		dialogSession === pending && pending
			? (meta?.cwd ?? pendingDialog?.cwd)
			: (trust?.cwd ?? meta?.cwd ?? pendingDialog?.cwd);
	const open = async () => {
		if (trust) {
			useInteractionStore.getState().selectTrust(trust.id);
			return;
		}
		if (!pending) return;
		const environment = environmentEntityRef(pending).environment;
		const original = statusForEnvironment(status, environment);
		const current = () => {
			const state = useRemoteConnectionStore.getState();
			return (
				available(state, environment) &&
				sameAttachment(original, statusForEnvironment(state.status, environment))
			);
		};
		if (!current()) return;
		noteUserIntent();
		const navigation = claimActivation();
		const intent = currentUserIntentToken();
		setWorking(true);
		try {
			if (!meta) {
				const summaries = await getExecutionApi(pending).getLoadedSessions();
				if (!current() || !isLatestActivation(navigation) || !isLatestUserIntent(intent)) return;
				const found = summaries.find((item) => item.meta.sessionId === pending)?.meta;
				if (!found) {
					// session_start can await input before createSession returns or the registry owns it.
					if (pendingDialog) {
						setDialog({ sessionId: pending, attachment: original });
						return;
					}
					throw new Error(t("remote.pendingExpired"));
				}
				useSessionsStore.setState((state) => ({
					sessions: [...state.sessions.filter((item) => item.sessionId !== pending), found],
				}));
			}
			useSessionsStore.getState().switchSession(pending);
		} catch (error) {
			if (current() && isLatestActivation(navigation) && isLatestUserIntent(intent))
				pushToast("warning", "remote.syncFailed", error instanceof Error ? error.message : String(error));
		} finally {
			setWorking(false);
		}
	};
	return createPortal(
		dialogSession === pending && pendingDialog ? (
			<div
				role="dialog"
				aria-modal
				aria-label={t("remote.pendingAttention")}
				className="fixed inset-0 z-40 flex items-center justify-center bg-ink/20"
			>
				<div className="w-[480px] max-w-[calc(100vw-32px)] rounded-xl bg-surface p-4 shadow-dialog">
					<div className="mb-3 flex items-center justify-between gap-2 text-ui-12 text-ink-faint">
						<span className="flex min-w-0 items-center gap-2 break-all">
							<ServerIcon size={13} className="shrink-0" /> {alias} {source ? `· ${displayPath(source)}` : ""}
						</span>
						<button type="button" onClick={() => setDialog(null)} aria-label={t("common.close")}>
							<CloseIcon size={12} />
						</button>
					</div>
					<InteractionDock sessionId={dialogSession} />
				</div>
			</div>
		) : (
			<div
				role="status"
				className="fixed bottom-4 right-4 z-30 w-[320px] max-w-[calc(100vw-32px)] rounded-xl bg-surface p-3 shadow-pop"
			>
				<div className="flex items-center gap-2 text-ui-13 text-ink-2">
					<span className="text-warn">
						<WarningIcon />
					</span>
					<span>{t("remote.pendingAttention")}</span>
				</div>
				{(alias || source) && (
					<p className="mt-1 break-all font-mono text-ui-11 text-ink-faint">
						{[alias, source && displayPath(source)].filter(Boolean).join(" · ")}
					</p>
				)}
				<button
					type="button"
					disabled={working}
					className="mt-2 rounded-lg px-2 py-1 text-ui-12 font-medium text-ink-faint hover:bg-hover hover:text-ink disabled:opacity-40"
					onClick={() => void open()}
				>
					{t("remote.review")}
				</button>
			</div>
		),
		document.body,
	);
}

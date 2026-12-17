import {
	type EnvironmentRef,
	environmentEntityRef,
	isRemoteConnectionBusy,
	type RemoteConnectionRecord,
	type RemoteConnectionStatus,
	type RemoteRecordCommand,
	type RemoteTokenCommand,
	type SshPreflight,
	sameEnvironment,
} from "@percho/shared";
import { useEffect, useId, useRef, useState } from "react";
import { useT } from "../../i18n";
import { useProjectsStore } from "../../stores/projects";
import {
	isRemoteProjectReady,
	type RemoteProjectEntry,
	statusForEnvironment,
	useRemoteConnectionStore,
} from "../../stores/remote-connection";
import { useLocalSettingsStore } from "../../stores/settings";
import { SettingsIcon } from "../icons/SettingsIcon";
import { ContextMenu } from "../ui/ContextMenu";
import { anchorOfElement, type MenuAnchor } from "../ui/place-menu";
import { Switch } from "../ui/Switch";
import { Tooltip } from "../ui/Tooltip";
import { RemoteActionError } from "./RemoteActionError";
import { RemoteAddDialog } from "./RemoteAddDialog";
import { RemoteModal } from "./RemoteModal";
import { RemoteModelReminder } from "./RemoteModelReminder";
import { RemoteProjectPicker } from "./RemoteProjectPicker";
import { remoteAvailability } from "./remote-availability";
import "./remote.css";

type Dialog =
	| { type: "add" }
	| { type: "details"; record: RemoteConnectionRecord }
	| { type: "project"; entry: RemoteProjectEntry }
	| {
			type: "stop" | "remove";
			record: RemoteConnectionRecord;
			command: RemoteRecordCommand;
	  }
	| { type: "target"; record: RemoteConnectionRecord; command: RemoteTokenCommand }
	| { type: "operations" }
	| { type: "reset"; token: string };

function detailsSnapshot(
	record: RemoteConnectionRecord,
	status: RemoteConnectionStatus | undefined,
	cached?: SshPreflight,
) {
	const partial = status?.nodePreparationNeeded;
	const probe = partial ? undefined : (status?.preflight ?? cached);
	const target = (partial ? status?.detectedTarget : probe?.target) ?? record.binding?.target;
	const platform = partial ? status?.detectedPlatform : probe;
	return {
		alias: record.alias,
		state: status?.state ?? "disconnected",
		errorKind: status?.errorKind,
		target: target ? { hostname: target.hostname, user: target.user, port: target.port } : undefined,
		service: partial
			? undefined
			: ((status?.state === "connected" ? record.binding?.releaseId : undefined) ??
				probe?.service?.releaseId ??
				probe?.installedReleaseId ??
				record.binding?.releaseId),
		platform: platform?.platform,
		arch: platform?.arch,
		glibc: platform?.glibc,
		nodeVersion: probe?.nodeVersion,
		node: partial ? undefined : (probe?.node ?? record.binding?.node),
		uid: probe?.uid ?? record.binding?.uid,
		agentDir: probe?.agentDir ?? record.binding?.canonicalAgentDir,
	};
}

function nodeFailureAdvice(phase?: RemoteConnectionStatus["failedPhase"]) {
	switch (phase) {
		case "preparingNode":
			return "remote.ux.nodeFailure.prepare";
		case "downloadingNode":
			return "remote.ux.nodeFailure.download";
		case "uploadingNode":
			return "remote.ux.nodeFailure.transfer";
		case "installingNode":
			return "remote.ux.nodeFailure.install";
		default:
			return undefined;
	}
}

function focusListEntry() {
	document.querySelector<HTMLElement>(".remote-list-header button:not(:disabled)")?.focus();
}

// A confirmation shown in a previous visit must not reopen on return.
const shownTokens = new Set<string>();
function observedConfirmations(store: ReturnType<typeof useRemoteConnectionStore.getState>) {
	const confirmations = new Map<string, { record: RemoteConnectionRecord; token: string }>();
	for (const record of store.catalog.records) {
		const status = remoteAvailability(store, record.connectionId).status;
		if (!status?.targetConfirmation) continue;
		const { token } = status.targetConfirmation;
		confirmations.set(JSON.stringify([status.epoch, record.connectionId, status.generation, token]), {
			record,
			token,
		});
	}
	return confirmations;
}

export function RemoteConnectionPanel({
	onModelSetup,
}: {
	onModelSetup?: (environment: EnvironmentRef) => void;
} = {}) {
	const intent = useLocalSettingsStore((state) => state.remoteManagement);
	return <ManagementVisit key={intent?.visit} target={intent?.target} onModelSetup={onModelSetup} />;
}

function StartupAutoConnect({ record, epoch }: { record: RemoteConnectionRecord; epoch: string }) {
	const t = useT();
	const description = useId();
	const save = useRemoteConnectionStore((state) => state.setStartupAutoConnect);
	const [saving, setSaving] = useState(false);
	const [failed, setFailed] = useState(false);
	const onCheckedChange = async (startupAutoConnect: boolean) => {
		setSaving(true);
		setFailed(false);
		try {
			await save({
				epoch,
				connectionId: record.connectionId,
				recordRevision: record.revision,
				startupAutoConnect,
			});
		} catch {
			setFailed(true);
		} finally {
			setSaving(false);
		}
	};
	return (
		<div className="mt-3">
			<div className="remote-detail">
				<span>{t("remote.startupAutoConnect.label")}</span>
				<Switch
					aria-label={t("remote.startupAutoConnect.label")}
					aria-describedby={description}
					checked={record.startupAutoConnect !== false}
					disabled={saving}
					onCheckedChange={onCheckedChange}
				/>
				<span className="fade-rule remote-rule" aria-hidden="true" />
			</div>
			<p id={description} className="remote-note">
				{t("remote.startupAutoConnect.description")}
			</p>
			{failed && (
				<p role="alert" className="remote-error-line">
					{t("remote.startupAutoConnect.saveFailed")}
				</p>
			)}
		</div>
	);
}

function ManagementVisit({
	target,
	onModelSetup,
}: {
	target?: EnvironmentRef | null;
	onModelSetup?: (environment: EnvironmentRef) => void;
}) {
	const t = useT();
	const store = useRemoteConnectionStore();
	const { status, catalog } = store;
	const addedProjects = useProjectsStore((state) => state.addedProjects);
	const [dialog, setDialog] = useState<Dialog | null>(null);
	const [menu, setMenu] = useState<{ id: string; anchor: MenuAnchor } | null>(null);
	const [error, setError] = useState("");
	const [rowErrors, setRowErrors] = useState<Record<string, string>>({});
	const [working, setWorking] = useState(false);
	const dialogRef = useRef(dialog);
	dialogRef.current = dialog;
	const workRef = useRef<symbol | null>(null);
	const listRef = useRef<HTMLUListElement>(null);
	const visibleTarget =
		target?.kind === "ssh"
			? catalog.records.find((record) => record.connectionId === target.connectionId)?.connectionId
			: undefined;
	useEffect(() => {
		if (!visibleTarget) return;
		const row = [...(listRef.current?.querySelectorAll<HTMLElement>("[data-connection-id]") ?? [])].find(
			(item) => item.dataset.connectionId === visibleTarget,
		);
		row?.scrollIntoView?.({ block: "nearest" });
	}, [visibleTarget]);
	useEffect(() => {
		return () => {
			const child = dialogRef.current;
			if (child?.type === "project") child.entry.cancelValidation();
			workRef.current = null;
		};
	}, []);
	const [initialConfirmations] = useState(() => observedConfirmations(store));
	useEffect(() => {
		let next: Dialog | undefined;
		for (const [key, confirmation] of observedConfirmations(store)) {
			if (shownTokens.has(key)) continue;
			shownTokens.add(key);
			if (shownTokens.size > 128) {
				const oldest = shownTokens.values().next().value;
				if (oldest) shownTokens.delete(oldest);
			}
			if (
				next ||
				initialConfirmations.has(key) ||
				dialogRef.current ||
				document.querySelectorAll('[role="dialog"][aria-modal="true"]').length > 1
			)
				continue;
			try {
				next = {
					type: "target",
					record: confirmation.record,
					command: { ...store.capture(confirmation.record.connectionId), token: confirmation.token },
				};
			} catch {
				/* state changed before capture */
			}
		}
		if (next) setDialog(next);
	}, [store, initialConfirmations]);
	const run = async (action: () => Promise<void>, close = false) => {
		if (working) return;
		const originalDialog = dialog;
		const work = Symbol();
		workRef.current = work;
		const closeOriginal = () =>
			setDialog((currentDialog) => (currentDialog === originalDialog ? null : currentDialog));
		setWorking(true);
		setError("");
		try {
			await action();
			if (close && workRef.current === work) closeOriginal();
		} catch (e) {
			if (workRef.current === work) setError(e instanceof Error ? e.message : String(e));
		} finally {
			if (workRef.current === work) {
				workRef.current = null;
				setWorking(false);
			}
		}
	};
	const start = (record: RemoteConnectionRecord, action: () => Promise<void>) => {
		const { connectionId } = record;
		setRowErrors((errors) => ({ ...errors, [connectionId]: "" }));
		void Promise.resolve()
			.then(action)
			.catch((e: unknown) => {
				const latest = remoteAvailability(useRemoteConnectionStore.getState(), connectionId);
				const message = e instanceof Error ? e.message : String(e);
				const reason = latest.failure?.error;
				if (!reason || !message.includes(reason)) {
					setRowErrors((errors) => ({ ...errors, [connectionId]: message }));
				}
			});
	};
	const closeDialog = () => {
		if (working) return;
		setDialog(null);
		setError("");
	};
	const connect = (record: RemoteConnectionRecord) => {
		setMenu(null);
		const latest = remoteAvailability(useRemoteConnectionStore.getState(), record.connectionId);
		if (!latest.pending && latest.status?.state !== "connected")
			start(record, () => store.connect(record.connectionId));
	};
	const confirm = (type: "stop" | "remove", record: RemoteConnectionRecord) => {
		setMenu(null);
		try {
			setDialog({ type, record, command: store.capture(record.connectionId) });
		} catch (e) {
			setError(String(e));
		}
	};
	const pendingDialog = (record: RemoteConnectionRecord) => {
		const pending = remoteAvailability(store, record.connectionId).status?.targetConfirmation;
		if (!pending) return;
		try {
			setDialog({
				type: "target",
				record,
				command: { ...store.capture(record.connectionId), token: pending.token },
			});
		} catch (e) {
			setError(String(e));
		}
	};
	const add = async (alias: string) => {
		if (dialog?.type !== "add") return;
		const id = await store.add(alias);
		setDialog(null);
		const record = useRemoteConnectionStore.getState().catalog.records.find((r) => r.connectionId === id);
		if (record) connect(record);
	};
	const detailRecord =
		dialog?.type === "details"
			? catalog.records.find((record) => record.connectionId === dialog.record.connectionId)
			: undefined;
	const detailAvailability =
		dialog?.type === "details" ? remoteAvailability(store, dialog.record.connectionId) : undefined;
	const detailStatus = detailAvailability?.status;
	const snapshot =
		dialog?.type === "details"
			? detailsSnapshot(
					detailRecord ?? dialog.record,
					detailStatus,
					store.getLastCheck(dialog.record.connectionId),
				)
			: null;
	const detailFailure = detailAvailability?.failure;
	const detailAdvice = nodeFailureAdvice(detailFailure?.failedPhase);
	const detailUpdate = detailStatus?.runtimeUpdate ?? detailFailure?.runtimeUpdate;
	const targetStatus =
		dialog?.type === "target" ? remoteAvailability(store, dialog.record.connectionId).status : undefined;
	const pendingTarget =
		dialog?.type === "target" &&
		targetStatus?.epoch === dialog.command.epoch &&
		targetStatus?.generation === dialog.command.generation &&
		targetStatus?.targetConfirmation?.token === dialog.command.token
			? targetStatus.targetConfirmation
			: undefined;
	const targetMissing =
		target?.kind === "ssh" &&
		!catalog.records.some(
			(r) => r.connectionId === target.connectionId && r.binding?.environmentId === target.environmentId,
		);
	return (
		<section className="remote-panel text-ui-13" aria-label={t("remote.title")}>
			<div className="remote-list-header">
				<h3 className="text-ui-13 font-medium">{t("remote.ux.listTitle")}</h3>
				<button
					type="button"
					className="remote-primary"
					disabled={!!catalog.error}
					onClick={() => {
						setError("");
						setDialog({ type: "add" });
					}}
				>
					{t("remote.ux.add")}
				</button>
			</div>
			{targetMissing && (
				<p role="alert" className="remote-note">
					{t("remote.unavailableEnvironment")}
				</p>
			)}
			{error && !dialog && <RemoteActionError message={error} />}
			{catalog.error ? (
				<div role="alert" className="remote-empty">
					{catalog.error}
					{catalog.resetToken && (
						<button
							type="button"
							className="remote-button"
							onClick={() => setDialog({ type: "reset", token: catalog.resetToken as string })}
						>
							{t("remote.ux.reset")}
						</button>
					)}
				</div>
			) : !catalog.records.length ? (
				<div className="remote-empty">
					<SettingsIcon name="server" size={27} />
					<strong>{t("remote.ux.empty")}</strong>
					<p>{t("remote.ux.emptyHint")}</p>
				</div>
			) : (
				<ul className="remote-list" ref={listRef}>
					{catalog.records.map((record) => {
						const availability = remoteAvailability(store, record.connectionId);
						const { status, pending, failure, sync } = availability;
						const connected = status?.state === "connected";
						const advice = nodeFailureAdvice(failure?.failedPhase);
						const actionError = rowErrors[record.connectionId];
						const environment = connected ? status.environment : undefined;
						const canAddProject = environment && isRemoteProjectReady(store, environment);
						const projectKnown =
							environment &&
							addedProjects.some((cwd) =>
								sameEnvironment(environmentEntityRef(cwd).environment, environment),
							);
						const busy = !!status && isRemoteConnectionBusy(status);
						const syncing = sync?.state === "recovering";
						return (
							<li
								className="remote-row"
								key={record.connectionId}
								data-connection-id={record.connectionId}
								aria-current={
									target?.kind === "ssh" && target.connectionId === record.connectionId
										? "location"
										: undefined
								}
							>
								<Switch
									checked={connected || (pending && !status?.targetConfirmation)}
									disabled={working || busy}
									aria-label={`${connected ? t("remote.disconnect") : t("remote.connect")} ${record.alias}`}
									onCheckedChange={() =>
										connected
											? start(record, () => store.disconnect(store.capture(record.connectionId)))
											: connect(record)
									}
								/>
								<div className="remote-host">
									<div className="remote-host-name">
										<SettingsIcon name="globe" size={14} />
										<span className="truncate">{record.alias}</span>
									</div>
									<div role="status" aria-busy={pending || syncing || undefined} className="remote-status">
										<span
											className={
												(pending && !status?.targetConfirmation) || syncing
													? "remote-spinner"
													: availability.cloud === "connected"
														? "remote-dot remote-dot-ok"
														: "remote-dot"
											}
										/>
										{t(availability.label)}
										{connected &&
											status.epoch !== undefined &&
											status.generation !== undefined &&
											status.environment?.kind === "ssh" &&
											status.environment.connectionId === record.connectionId &&
											record.binding?.environmentId === status.environment.environmentId &&
											onModelSetup && (
												<RemoteModelReminder
													key={JSON.stringify([
														status.epoch,
														status.generation,
														status.instanceId,
														status.environment.environmentId,
													])}
													environment={status.environment}
													epoch={status.epoch}
													generation={status.generation}
													instanceId={status.instanceId}
													onOpen={onModelSetup}
													onUnavailable={() => setError(t("notifications.targetUnavailable"))}
												/>
											)}
									</div>
									{(failure || availability.syncError) && (
										<p className="remote-error-line">
											{failure?.stopUnconfirmed
												? t("remote.ux.stopUnconfirmed")
												: failure
													? t(`remote.ux.failure.${failure.errorKind ?? "other"}`)
													: t(availability.description)}{" "}
											{availability.dnsHint && t("remote.availability.dnsHint")}{" "}
											{failure?.failedPhase && t(`remote.phase.${failure.failedPhase}`)} {advice && t(advice)}{" "}
											<button type="button" onClick={() => setDialog({ type: "details", record })}>
												{t("remote.ux.details")}
											</button>
										</p>
									)}
									{status?.nodePreparationNeeded && (
										<p className="remote-note">{t("remote.ux.nodePreparationNeeded")}</p>
									)}
									{status?.cancelledUncertain && (
										<p className="remote-note">{t("remote.ux.checkRemoteState")}</p>
									)}
									{actionError && <RemoteActionError message={actionError} />}
								</div>
								<div className="remote-actions">
									{canAddProject && (
										<Tooltip label={t("remote.openProject")} align="end">
											<button
												type="button"
												className="remote-button"
												aria-label={t(projectKnown ? "remote.openProject" : "remote.ux.addProject")}
												onClick={(event) => {
													event.currentTarget.focus();
													try {
														const entry = store.beginProjectEntry(record.connectionId);
														setError("");
														setDialog({ type: "project", entry });
													} catch (e) {
														setError(String(e));
													}
												}}
											>
												<SettingsIcon name="folder" size={16} />
												{!projectKnown && t("remote.ux.addProject")}
											</button>
										</Tooltip>
									)}
									{status?.targetConfirmation && (
										<button type="button" className="remote-button" onClick={() => pendingDialog(record)}>
											{t("remote.ux.continueTarget")}
										</button>
									)}
									{pending && status?.state !== "stopping" && (
										<button
											type="button"
											className="remote-button"
											disabled={working || status?.phase === "cancelling"}
											onClick={() =>
												start(record, () => store.disconnect(store.capture(record.connectionId)))
											}
										>
											{t("common.cancel")}
										</button>
									)}
									{failure && !busy && failure.errorKind !== "newerRuntime" && (
										<button type="button" className="remote-button" onClick={() => connect(record)}>
											{t("remote.ux.retry")}
										</button>
									)}
									{!pending && (
										<Tooltip label={t("remote.ux.more")} align="end">
											<button
												type="button"
												className="remote-icon"
												aria-label={`${t("remote.ux.more")} ${record.alias}`}
												aria-expanded={menu?.id === record.connectionId}
												onClick={(event) => {
													event.currentTarget.focus();
													setMenu(
														menu?.id === record.connectionId
															? null
															: { id: record.connectionId, anchor: anchorOfElement(event.currentTarget) },
													);
												}}
											>
												<SettingsIcon name="more" />
											</button>
										</Tooltip>
									)}
								</div>
								{menu?.id === record.connectionId && (
									<ContextMenu
										keyboard
										focusFallback={focusListEntry}
										anchor={menu.anchor}
										onClose={() => setMenu(null)}
										items={[
											{
												key: "details",
												label: t("remote.ux.details"),
												onSelect: () => setDialog({ type: "details", record }),
											},
											...(connected
												? [
														{
															key: "reconnect",
															label: t("remote.ux.reconnect"),
															onSelect: () =>
																start(record, () => store.reconnect(store.capture(record.connectionId))),
														},
														{
															key: "disconnect",
															label: t("remote.disconnect"),
															onSelect: () =>
																start(record, () => store.disconnect(store.capture(record.connectionId))),
														},
														{
															key: "stop",
															label: t("remote.stopService"),
															onSelect: () => confirm("stop", record),
														},
													]
												: [
														{
															key: "connect",
															label: t("remote.connect"),
															disabled: busy,
															onSelect: () => connect(record),
														},
													]),
											{
												key: "remove",
												label: t("remote.forget"),
												disabled: busy,
												separatorBefore: true,
												onSelect: () => confirm("remove", record),
											},
										]}
									/>
								)}
								<span className="fade-rule remote-rule" aria-hidden="true" />
							</li>
						);
					})}
				</ul>
			)}
			{((status.operations?.length ?? 0) > 0 || status.operationsTruncated) && (
				<button
					type="button"
					className="remote-button mt-4"
					onClick={() => setDialog({ type: "operations" })}
				>
					{t("remote.ux.operations")}
				</button>
			)}
			{dialog?.type === "add" && (
				<RemoteAddDialog
					aliasesSaved={catalog.records.map((r) => r.alias)}
					onClose={closeDialog}
					onSave={add}
				/>
			)}
			{dialog?.type === "project" && (
				<RemoteProjectPicker
					entry={dialog.entry}
					onClose={() => setDialog((currentDialog) => (currentDialog === dialog ? null : currentDialog))}
				/>
			)}
			{dialog && dialog.type !== "add" && dialog.type !== "project" && (
				<RemoteModal
					title={t(
						dialog.type === "details"
							? "remote.ux.details"
							: dialog.type === "stop"
								? "remote.stopService"
								: dialog.type === "remove"
									? "remote.forget"
									: dialog.type === "target"
										? "remote.ux.targetTitle"
										: dialog.type === "reset"
											? "remote.ux.reset"
											: "remote.ux.operations",
					)}
					onClose={closeDialog}
					locked={working}
					footer={
						<>
							<button
								type="button"
								data-initial-focus={
									dialog.type === "stop" ||
									dialog.type === "remove" ||
									dialog.type === "target" ||
									dialog.type === "reset" ||
									undefined
								}
								className="remote-button"
								onClick={closeDialog}
							>
								{t(dialog.type === "target" ? "common.close" : "common.cancel")}
							</button>
							{dialog.type !== "details" && dialog.type !== "operations" && (
								<button
									type="button"
									className="remote-primary"
									disabled={working || (dialog.type === "target" && !pendingTarget)}
									onClick={() => {
										if (dialog.type === "stop") {
											setDialog(null);
											start(dialog.record, () => store.stopService(dialog.command));
										} else if (dialog.type === "remove")
											void run(
												() => store.forget({ ...dialog.command, recordRevision: dialog.record.revision }),
												true,
											);
										else if (dialog.type === "target") {
											setDialog(null);
											if (pendingTarget) start(dialog.record, () => store.confirmTarget(dialog.command));
										} else if (dialog.type === "reset")
											void run(() => store.resetCatalog(dialog.token), true);
									}}
								>
									{working
										? t("remote.ux.working")
										: t(
												dialog.type === "stop"
													? "remote.confirmStop"
													: dialog.type === "remove"
														? "remote.confirmForget"
														: dialog.type === "target"
															? "remote.ux.confirmTarget"
															: "remote.ux.reset",
											)}
								</button>
							)}
						</>
					}
				>
					{dialog.type === "details" && (
						<>
							<p className="remote-detail">
								<span>{t("remote.alias")}</span>
								<b>{dialog.record.alias}</b>
								<span className="fade-rule remote-rule" aria-hidden="true" />
							</p>
							<p className="remote-detail">
								<span>{t("remote.ux.status")}</span>
								<b>{detailAvailability && t(detailAvailability.label)}</b>
								<span className="fade-rule remote-rule" aria-hidden="true" />
							</p>
							{detailStatus?.nodePreparationNeeded && (
								<p className="remote-note">{t("remote.ux.nodePreparationNeeded")}</p>
							)}
							<p className="remote-note">
								{detailStatus?.state === "connected" || detailStatus?.nodePreparationNeeded
									? t("remote.ux.currentInfo")
									: t("remote.ux.lastChecked")}
							</p>
							<p className="remote-detail">
								<span>{t("remote.ux.address")}</span>
								<b>
									{snapshot?.target
										? `${snapshot.target.user}@${snapshot.target.hostname}:${snapshot.target.port}`
										: t("remote.ux.unknown")}
								</b>
								<span className="fade-rule remote-rule" aria-hidden="true" />
							</p>
							<p className="remote-detail">
								<span>{t("remote.ux.service")}</span>
								<b>{snapshot?.service ?? t("remote.ux.unknown")}</b>
								<span className="fade-rule remote-rule" aria-hidden="true" />
							</p>
							{detailUpdate && (
								<p className="remote-note">
									{t("remote.updateVersions")}: {detailUpdate.fromReleaseId ?? t("remote.ux.unknown")} →{" "}
									{detailUpdate.toReleaseId}
								</p>
							)}
							{detailAvailability?.sync && detailAvailability.sync.state !== "ready" && (
								<div className="remote-note">
									<p>{t(detailAvailability.description)}</p>
									{detailAvailability.sync.error && (
										<details>
											<summary>{t("remote.errorDetails")}</summary>
											<pre className="remote-code">{detailAvailability.sync.error}</pre>
										</details>
									)}
								</div>
							)}
							{detailFailure && (
								<div className="remote-note">
									{detailFailure.failedPhase && (
										<p>
											{t("remote.failedPhase")}: {t(`remote.phase.${detailFailure.failedPhase}`)}
										</p>
									)}
									<p>{t(`remote.ux.failure.${detailFailure.errorKind ?? "other"}`)}</p>
									{detailAvailability?.dnsHint && <p>{t("remote.availability.dnsHint")}</p>}
									{detailAdvice && <p>{t(detailAdvice)}</p>}
									<details>
										<summary>{t("remote.errorDetails")}</summary>
										<pre className="remote-code">{detailFailure.error}</pre>
									</details>
								</div>
							)}
							{snapshot &&
								(snapshot.node || snapshot.uid !== undefined || snapshot.agentDir || snapshot.platform) && (
									<details className="remote-note">
										<summary>{t("remote.ux.technical")}</summary>
										<p className="break-all">
											{snapshot.platform ?? t("remote.ux.unknown")} {snapshot.arch} · glibc{" "}
											{snapshot.glibc ?? t("remote.ux.unknown")} · Node{" "}
											{snapshot.nodeVersion ?? t("remote.ux.unknown")} · UID{" "}
											{snapshot.uid ?? t("remote.ux.unknown")}
											<br />
											{snapshot.node ?? t("remote.ux.unknown")}
											<br />
											{snapshot.agentDir ?? t("remote.ux.unknown")}
										</p>
									</details>
								)}
							{detailRecord && (
								<StartupAutoConnect
									key={detailRecord.connectionId}
									record={detailRecord}
									epoch={catalog.epoch}
								/>
							)}
							<div className="mt-4 flex flex-wrap gap-2">
								{(detailFailure || detailStatus?.nodePreparationNeeded) &&
									detailFailure?.errorKind !== "newerRuntime" && (
										<button
											type="button"
											className="remote-button"
											disabled={detailAvailability?.pending || working}
											onClick={() => {
												setDialog(null);
												connect(dialog.record);
											}}
										>
											{t(detailFailure ? "remote.ux.retry" : "remote.connect")}
										</button>
									)}
								<button
									type="button"
									className="remote-button"
									disabled={detailAvailability?.pending || detailStatus?.state === "connected" || working}
									onClick={() => {
										const command = store.capture(dialog.record.connectionId);
										setDialog(null);
										start(dialog.record, () => store.preflight(command));
									}}
								>
									{t("remote.preflight")}
								</button>
								<button
									type="button"
									className="remote-button"
									disabled={working}
									onClick={() =>
										void run(async () => {
											await navigator.clipboard.writeText(JSON.stringify(snapshot, null, 2));
										})
									}
								>
									{t("remote.ux.copyDiagnostics")}
								</button>
							</div>
							{detailStatus?.state === "connected" && (
								<p className="remote-note">{t("remote.ux.disconnectFirst")}</p>
							)}
						</>
					)}
					{dialog.type === "stop" && (
						<p className="remote-intro">
							{dialog.record.alias}: {t("remote.stopHint")}
						</p>
					)}
					{dialog.type === "remove" && (
						<p className="remote-intro">
							{dialog.record.alias}: {t("remote.forgetHint")} {t("remote.ux.removeHint")}
						</p>
					)}
					{dialog.type === "reset" && <p className="remote-intro">{t("remote.ux.resetHint")}</p>}
					{dialog.type === "target" && (
						<>
							<p className="remote-intro">
								{dialog.record.alias}: {t("remote.ux.targetHint")}
							</p>
							<p className="break-all">
								{pendingTarget
									? `${pendingTarget.target.user}@${pendingTarget.target.hostname}:${pendingTarget.target.port}`
									: t("remote.unavailableEnvironment")}
							</p>
						</>
					)}
					{dialog.type === "operations" && (
						<>
							<p className="remote-note">{t("remote.unknownHint")}</p>
							{status.operationsTruncated && (
								<p role="alert" className="remote-note">
									{t("remote.ux.truncated")}
								</p>
							)}
							{status.operations?.map((operation) => (
								<div key={operation.id} className="remote-detail">
									<span>
										{new Date(operation.createdAt).toLocaleString()} ·{" "}
										{t(`remote.receipt.${operation.receipt?.state ?? "unknown"}`)}
										<br />
										{operation.environment.kind === "ssh"
											? (catalog.records.find(
													(record) =>
														operation.environment.kind === "ssh" &&
														record.connectionId === operation.environment.connectionId &&
														record.binding?.environmentId === operation.environment.environmentId,
												)?.alias ?? t("remote.unavailableEnvironment"))
											: t("remote.unavailableEnvironment")}
										<br />
										{operation.operation.instanceId}
									</span>
									<div>
										<button
											type="button"
											className="remote-button"
											disabled={
												working || statusForEnvironment(status, operation.environment)?.state !== "connected"
											}
											onClick={() => void run(() => store.checkOperation(operation.id))}
										>
											{t("remote.check")}
										</button>
										<button
											type="button"
											className="remote-button"
											disabled={working || operation.gcSessionId !== undefined}
											onClick={() => void run(() => store.dismissOperation(operation.id))}
										>
											{t("remote.checked")}
										</button>
									</div>
									<span className="fade-rule remote-rule" aria-hidden="true" />
								</div>
							))}
						</>
					)}
					{working && (
						<p role="status" className="remote-note">
							<span className="remote-spinner" /> {t("remote.ux.working")}
						</p>
					)}
					{error && <RemoteActionError message={error} />}
				</RemoteModal>
			)}
		</section>
	);
}

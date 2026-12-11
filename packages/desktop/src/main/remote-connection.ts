import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
	checkSshRequirements,
	inspectSshRuntimeRelease,
	installSshRuntime,
	preflightSsh,
	probeSshBootstrapHost,
	RemoteMutationUnknownError,
	remoteAuthGuide,
	resolveSshNode,
	resolveSshTarget,
	type SshBootstrapHost,
	SshRuntimeConnection,
	selectSshRuntime,
	sshFailureKind,
	stageSshManagedNode,
	stopSshRuntime,
} from "@percho/backend";
import {
	compareRuntimeReleaseIds,
	type EnvironmentRef,
	environmentEntityKey,
	isRemoteConnectionBusy,
	isRemoteServiceStopped,
	type LoadedSessionSummary,
	type MutationReceipt,
	REMOTE_ROUTE_CHANGED,
	type RemoteAddCommand,
	type RemoteCatalogSnapshot,
	type RemoteConnectionFailure,
	type RemoteConnectionPhase,
	type RemoteConnectionRecord,
	type RemoteConnectionStatus,
	type RemoteRecordCommand,
	type RemoteRemoveCommand,
	type RemoteStartupAutoConnectCommand,
	type RemoteSwitchCommand,
	type RemoteTokenCommand,
	type SessionCloseIntent,
	type SessionEventEnvelope,
	type SshPreflight,
	SUBSCRIPTION_TABLE,
	type SubscriptionPayload,
	sameEnvironment,
	type UncertainRemoteOperation,
} from "@percho/shared";
import { app } from "electron";
import { environmentRouter } from "./environment-router";
import { sendToRenderer } from "./ipc/send";
import { RemoteCatalog } from "./remote-catalog";
import { logRemoteConnectionFailure } from "./remote-diagnostics";
import {
	downloadRuntimeArtifact,
	managedNodeArtifact,
	type RuntimeManifest,
	readRuntimeManifest,
} from "./remote-runtime-download";
import { observeTaskNotification, taskNotificationObserver } from "./task-notifications";

const MAX_UNCERTAIN_OPERATIONS = 128;
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const identityError = (error: unknown) => /identity|saved SSH|catalog|target changed/i.test(message(error));
const targetEquals = (a: SshPreflight["target"], b: SshPreflight["target"]) =>
	a.hostname === b.hostname && a.user === b.user && a.port === b.port;

type SshIdentity = Pick<
	SshPreflight,
	"target" | "uid" | "agentDir" | "agentDataExists" | "environmentId" | "serviceState" | "service"
>;
type NodePreparation = { host: SshBootstrapHost; artifact: ReturnType<typeof managedNodeArtifact> };
const environmentFor = (
	record: RemoteConnectionRecord,
): Extract<EnvironmentRef, { kind: "ssh" }> | undefined =>
	record.binding
		? { kind: "ssh", connectionId: record.connectionId, environmentId: record.binding.environmentId }
		: undefined;

const maintenanceIdentityKey = (
	identity: Partial<Pick<SshPreflight, "environmentId" | "uid" | "agentDir" | "target">>,
) =>
	JSON.stringify([
		identity.environmentId,
		identity.uid,
		identity.agentDir,
		identity.target?.hostname,
		identity.target?.user,
		identity.target?.port,
	]);

/** One desktop-owned intent. Network work is cancellable; only short catalog commits are serialized. */
export class RemoteConnectionManager {
	private readonly epoch = randomUUID();
	private readonly catalog = new RemoteCatalog(this.epoch);
	private loaded?: Promise<void>;
	private status: RemoteConnectionStatus = {
		revision: 0,
		state: "disconnected",
		epoch: this.epoch,
		generation: 0,
	};
	private generation = 0;
	private mutations: Promise<void> = Promise.resolve();
	private readonly failures: Record<string, RemoteConnectionFailure> = {};
	private approvedTarget?: { recordId: string; generation: number; target: SshPreflight["target"] };
	private controller?: AbortController;
	private connection?: SshRuntimeConnection;
	private detach?: () => void;
	/** Runtime intent for automatic attempts; separate from the saved startup preference. */
	private autoConnect = true;
	private retryCount = 0;
	private retryTimer?: ReturnType<typeof setTimeout>;
	private readonly clientTag = randomUUID();
	private authorize: () => Promise<void> = async () => {};
	private readonly uncertain = new Map<string, UncertainRemoteOperation>();
	private readonly gcInFlight = new Set<string>();
	private operationsTruncated = false;
	private closing: Promise<void> = Promise.resolve();
	private readonly pendingWork = new Map<number, Set<Promise<unknown>>>();
	private trackWork<T>(generation: number, work: Promise<T>): Promise<T> {
		const jobs = this.pendingWork.get(generation) ?? new Set<Promise<unknown>>();
		this.pendingWork.set(generation, jobs);
		jobs.add(work);
		return work.finally(() => {
			jobs.delete(work);
			if (!jobs.size) this.pendingWork.delete(generation);
		});
	}
	private async authorizeIntent(signal: AbortSignal): Promise<void> {
		if (signal.aborted) throw new Error("SSH connection cancelled");
		let abort!: () => void;
		const cancelled = new Promise<never>((_resolve, reject) => {
			abort = () => reject(new Error("SSH connection cancelled"));
			signal.addEventListener("abort", abort, { once: true });
		});
		try {
			await Promise.race([this.authorize(), cancelled]);
		} finally {
			signal.removeEventListener("abort", abort);
		}
	}
	private readonly unconfirmedStops = new Set<string>();
	private maintenanceKey(record: RemoteConnectionRecord): string {
		const b = record.binding;
		return maintenanceIdentityKey({
			environmentId: b?.environmentId,
			uid: b?.uid,
			agentDir: b?.canonicalAgentDir,
			target: b?.target,
		});
	}

	constructor(
		private readonly distribution = {
			manifest: () =>
				readRuntimeManifest(
					app.isPackaged
						? join(process.resourcesPath, "remote-runtime/manifest.json")
						: join(app.getAppPath(), "resources/remote-runtime/manifest.json"),
				),
			download: (
				item: RuntimeManifest["artifacts"]["arm64"],
				signal: AbortSignal,
				onDownloading?: () => void,
			) =>
				downloadRuntimeArtifact(
					item,
					join(app.getPath("userData"), "runtime-downloads"),
					signal,
					fetch,
					onDownloading,
				),
			install: installSshRuntime,
			inspect: inspectSshRuntimeRelease,
			select: selectSshRuntime,
			stop: stopSshRuntime,
		},
	) {}

	private serial<T>(action: () => T | Promise<T>): Promise<T> {
		const result = this.mutations.then(action);
		this.mutations = result.then(
			() => {},
			() => {},
		);
		return result;
	}
	private publishCatalog(catalog: RemoteCatalogSnapshot): RemoteCatalogSnapshot {
		sendToRenderer(SUBSCRIPTION_TABLE.onRemoteCatalog.channel, catalog);
		return catalog;
	}
	private ensure(): Promise<void> {
		this.loaded ??= this.catalog.load().then((catalog) => {
			this.publishCatalog(catalog);
			if (catalog.error) {
				this.update({ state: "error", error: catalog.error, errorKind: "identity" });
				return;
			}
			const record = catalog.records.find((item) => item.connectionId === catalog.lastSuccessfulConnectionId);
			this.update({
				state: "disconnected",
				connectionId: record?.connectionId,
				alias: record?.alias,
				environment: record && environmentFor(record),
			});
		});
		return this.loaded;
	}
	private update(patch: Omit<RemoteConnectionStatus, "revision">): RemoteConnectionStatus {
		if (
			patch.state === "error" &&
			patch.error &&
			(this.status.state !== "error" ||
				this.status.generation !== this.generation ||
				this.status.connectionId !== patch.connectionId ||
				this.status.error !== patch.error ||
				this.status.errorKind !== patch.errorKind ||
				this.status.failedPhase !== patch.failedPhase)
		)
			logRemoteConnectionFailure(patch, this.status.state === "connected");
		if (patch.state === "error" && patch.connectionId && patch.error) {
			this.failures[patch.connectionId] = {
				error: patch.error,
				errorKind: patch.errorKind,
				failedPhase: patch.failedPhase ?? patch.phase,
				runtimeUpdate: patch.runtimeUpdate,
				stopUnconfirmed: patch.stopUnconfirmed,
			};
		}
		const record = patch.connectionId
			? this.catalog.snapshot().records.find((r) => r.connectionId === patch.connectionId)
			: undefined;
		this.status = {
			stopUnconfirmed: !!record && this.unconfirmedStops.has(this.maintenanceKey(record)),
			...patch,
			epoch: this.epoch,
			generation: this.generation,
			revision: this.status.revision + 1,
			operations: [...this.uncertain.values()],
			operationsTruncated: this.operationsTruncated,
			failures: { ...this.failures },
		};
		sendToRenderer(SUBSCRIPTION_TABLE.onRemoteConnectionStatus.channel, this.status);
		return this.status;
	}
	private assert(command: RemoteRecordCommand): RemoteConnectionRecord {
		if (command.epoch !== this.epoch || command.generation !== this.generation)
			throw new Error("SSH connection changed; refresh before trying again");
		return this.catalog.record(command.connectionId);
	}
	private assertAvailable(): void {
		if (isRemoteConnectionBusy(this.status) || this.connection)
			throw new Error(
				"A remote connection is already being established or active; cancel or disconnect first",
			);
	}
	private clearTransport(): void {
		if (this.status.environment) taskNotificationObserver.detach(this.status.environment);
		clearTimeout(this.retryTimer);
		this.retryTimer = undefined;
		this.approvedTarget = undefined;
		this.controller?.abort();
		this.controller = undefined;
		this.detach?.();
		this.detach = undefined;
		const connection = this.connection;
		this.connection = undefined;
		this.closing = Promise.all([this.closing, connection?.disconnect()]).then(() => {});
	}
	private reserve(
		record: RemoteConnectionRecord,
		state: "checking" | "connecting",
		keepFailure = false,
	): number {
		this.clearTransport();
		this.generation++;
		this.controller = new AbortController();
		if (!keepFailure) delete this.failures[record.connectionId];
		this.update({
			state,
			connectionId: record.connectionId,
			alias: record.alias,
			environment: environmentFor(record),
		});
		return this.generation;
	}
	private command(): RemoteRecordCommand {
		if (!this.status.connectionId) throw new Error("No SSH connection selected");
		return { epoch: this.epoch, generation: this.generation, connectionId: this.status.connectionId };
	}
	private current(generation: number): boolean {
		return generation === this.generation && !!this.controller && !this.controller.signal.aborted;
	}
	async getStatus(): Promise<RemoteConnectionStatus> {
		await this.ensure();
		return this.status;
	}
	async getCatalog(): Promise<RemoteCatalogSnapshot> {
		await this.ensure();
		if (!this.catalog.snapshot().error) return this.catalog.snapshot();
		return this.serial(async () => {
			const snapshot = await this.catalog.load();
			this.publishCatalog(snapshot);
			if (!snapshot.error) this.update({ state: "disconnected" });
			return snapshot;
		});
	}
	async setStartupAutoConnect(command: RemoteStartupAutoConnectCommand): Promise<RemoteCatalogSnapshot> {
		await this.ensure();
		return this.serial(async () => {
			if (command.epoch !== this.epoch) throw new Error("SSH catalog changed; refresh before trying again");
			const catalog = await this.catalog.setStartupAutoConnect(
				command.connectionId,
				command.recordRevision,
				command.startupAutoConnect,
			);
			return this.publishCatalog(catalog);
		});
	}
	async add(command: RemoteAddCommand): Promise<{ connectionId: string; catalog: RemoteCatalogSnapshot }> {
		await this.ensure();
		return this.serial(async () => {
			if (command.epoch !== this.epoch || command.generation !== this.generation)
				throw new Error("SSH connection changed; refresh before adding");
			if (isRemoteConnectionBusy(this.status))
				throw new Error("Finish or cancel the current SSH operation first");
			const result = await this.catalog.add(command.alias, command.catalogRevision);
			this.publishCatalog(result.catalog);
			return result;
		});
	}
	async resetCatalog(command: { epoch: string; token: string }): Promise<RemoteCatalogSnapshot> {
		await this.ensure();
		return this.serial(async () => {
			if (command.epoch !== this.epoch || isRemoteConnectionBusy(this.status) || this.connection)
				throw new Error("SSH reset confirmation expired");
			const catalog = await this.catalog.reset(command.token);
			this.generation++;
			this.update({ state: "disconnected" });
			return this.publishCatalog(catalog);
		});
	}
	async forget(command: RemoteRemoveCommand): Promise<RemoteCatalogSnapshot> {
		await this.ensure();
		return this.serial(async () => {
			const record = this.assert(command);
			if (record.revision !== command.recordRevision) throw new Error("SSH removal confirmation expired");
			if (this.status.state === "stopping") throw new Error("Remote service stop is still in progress");
			const active = this.status.connectionId === record.connectionId;
			if (active && isRemoteConnectionBusy(this.status))
				throw new Error("Cancel the SSH operation before removing this connection");
			if (active) {
				this.autoConnect = false;
				this.clearTransport();
				this.update({ ...this.status, state: "connecting", phase: "cancelling" });
				await this.closing;
				this.release();
			}
			const catalog = await this.catalog.remove(record.connectionId, record.revision);
			delete this.failures[record.connectionId];
			if (active) this.update({ state: "disconnected" });
			return this.publishCatalog(catalog);
		});
	}
	private release(): RemoteConnectionStatus {
		const stopUnconfirmed =
			this.status.stopUnconfirmed ||
			this.unconfirmedStops.has(maintenanceIdentityKey(this.status.preflight ?? {}));
		this.autoConnect = false;
		this.generation++;
		this.clearTransport();
		return this.update({
			state: "disconnected",
			connectionId: this.status.connectionId,
			alias: this.status.alias,
			environment: this.status.environment,
			stopUnconfirmed,
		});
	}
	async disconnect(command: RemoteRecordCommand): Promise<RemoteConnectionStatus> {
		await this.ensure();
		const cleanup = await this.serial(() => {
			this.assert(command);
			if (command.connectionId !== this.status.connectionId)
				throw new Error("This SSH connection is not active");
			if (this.status.state === "stopping") throw new Error("Remote service stop is still in progress");
			const jobs = [...(this.pendingWork.get(this.generation) ?? [])];
			const uncertain =
				jobs.length > 0 &&
				this.status.state !== "connected" &&
				this.status.state !== "checking" &&
				!["checkingVersion", "preparing", "downloading", "preparingNode", "downloadingNode"].includes(
					this.status.phase ?? "",
				);
			this.autoConnect = false;
			this.clearTransport();
			this.update({
				...this.status,
				state: "connecting",
				phase: "cancelling",
				installation: undefined,
				targetConfirmation: undefined,
			});
			return { jobs, closing: this.closing, uncertain };
		});
		await Promise.allSettled(cleanup.jobs);
		await Promise.all([cleanup.closing, this.closing]);
		return this.serial(() => {
			if (command.generation !== this.generation) return this.status;
			this.release();
			return this.update({ ...this.status, phase: undefined, cancelledUncertain: cleanup.uncertain });
		});
	}
	/** Application teardown only; no public IPC path may bypass observed target checks. */
	async shutdown(): Promise<void> {
		const cleanup = await this.serial(() => {
			const jobs = [...this.pendingWork.values()].flatMap((items) => [...items]);
			this.release();
			return { jobs, closing: this.closing };
		});
		await Promise.allSettled([...cleanup.jobs, cleanup.closing]);
	}
	preflight(command: RemoteRecordCommand): Promise<SshPreflight | null> {
		return this.trackWork(command.generation + 1, this.check(command));
	}
	private async check(command: RemoteRecordCommand): Promise<SshPreflight | null> {
		await this.ensure();
		const { record, generation, signal } = await this.serial(() => {
			const record = this.assert(command);
			this.assertAvailable();
			const generation = this.reserve(record, "checking");
			return { record, generation, signal: this.controller!.signal };
		});
		try {
			await this.closing;
			await this.authorizeIntent(signal);
			if (!this.current(generation)) throw new Error("SSH check cancelled");
			const result = await this.probeRemote(record, signal);
			if (!this.current(generation)) throw new Error("SSH check cancelled");
			this.controller = undefined;
			if ("host" in result) {
				this.update({
					...this.status,
					state: "disconnected",
					nodePreparationNeeded: true,
					detectedTarget: result.host.target,
					detectedPlatform: { platform: "linux", arch: result.host.arch, glibc: result.host.glibc },
				});
				return null;
			}
			const probe = result;
			const maintenanceKey = maintenanceIdentityKey(probe);
			if (probe.ownerReleased === true) this.unconfirmedStops.delete(maintenanceKey);
			this.update({
				...this.status,
				state: "disconnected",
				preflight: probe,
				stopUnconfirmed: this.unconfirmedStops.has(maintenanceKey),
			});
			return probe;
		} catch (error) {
			if (signal.aborted) throw new Error("SSH check cancelled");
			this.fail(error, generation);
			throw error;
		}
	}
	async connect(command: RemoteRecordCommand): Promise<RemoteConnectionStatus> {
		return this.start(command, "manual");
	}
	/** Compatibility entry for older renderers; installation is part of connecting now. */
	async prepareInstall(command: RemoteRecordCommand): Promise<RemoteConnectionStatus> {
		return this.connect(command);
	}
	async reconnect(command: RemoteRecordCommand): Promise<RemoteConnectionStatus> {
		await this.ensure();
		const { record, generation } = await this.serial(() => {
			const record = this.assert(command);
			if (this.status.state !== "connected" || this.status.connectionId !== record.connectionId)
				throw new Error("Connect before reconnecting this server");
			this.release();
			this.autoConnect = true;
			this.retryCount = 0;
			return { record, generation: this.reserve(record, "connecting") };
		});
		return this.run(record, generation, false);
	}
	async switchConnection(command: RemoteSwitchCommand): Promise<RemoteConnectionStatus> {
		await this.ensure();
		const { record, generation } = await this.serial(() => {
			const record = this.assert(command);
			if (
				!this.connection ||
				this.status.state !== "connected" ||
				this.status.connectionId !== command.currentConnectionId
			)
				throw new Error("SSH switch confirmation expired");
			if (command.currentConnectionId === command.connectionId)
				throw new Error("SSH target is already connected");
			this.release();
			this.autoConnect = true;
			this.retryCount = 0;
			return { record, generation: this.reserve(record, "connecting") };
		});
		return this.run(record, generation, false);
	}
	private async start(
		command: RemoteRecordCommand,
		intent: "manual" | "startup" | "retry",
	): Promise<RemoteConnectionStatus> {
		await this.ensure();
		const automatic = intent !== "manual";
		const reservation = await this.serial(() => {
			const record = this.assert(command);
			if (
				intent === "startup" &&
				(this.status.state !== "disconnected" ||
					record.connectionId !== this.catalog.snapshot().lastSuccessfulConnectionId ||
					!record.binding?.target ||
					record.startupAutoConnect === false)
			)
				return undefined;
			if (
				automatic &&
				(!this.autoConnect || (this.status.state !== "reconnecting" && this.status.state !== "disconnected"))
			)
				throw new Error("SSH automatic connection cancelled");
			if (automatic && this.status.state === "reconnecting")
				this.update({ ...this.status, state: "disconnected" });
			this.assertAvailable();
			if (!automatic) {
				this.autoConnect = true;
				this.retryCount = 0;
			}
			return { record, generation: this.reserve(record, "connecting", intent === "retry") };
		});
		return reservation ? this.run(reservation.record, reservation.generation, automatic) : this.status;
	}
	private async checkIdentity(
		record: RemoteConnectionRecord,
		probe: SshIdentity,
		signal: AbortSignal,
	): Promise<void> {
		if (probe.agentDataExists && !probe.environmentId)
			throw new Error("Remote identity missing from existing agent data; maintenance was refused");
		if (
			probe.serviceState === "running" &&
			(!probe.environmentId ||
				probe.service?.environmentId !== probe.environmentId ||
				probe.service.uid !== probe.uid ||
				probe.service.canonicalAgentDir !== probe.agentDir)
		)
			throw new Error("Remote identity changed between stored data and the running service");
		for (const saved of this.catalog.snapshot().records) {
			const known = saved.binding;
			if (saved.connectionId === record.connectionId || !known) continue;
			const target = known.target ?? (await resolveSshTarget(saved.alias, signal));
			if (!targetEquals(target, probe.target)) continue;
			if (!known.target && !record.binding)
				throw new Error(
					`Remote identity confirmation required for saved SSH connection ${saved.alias}; connect it before using a new alias`,
				);
			if (
				known.uid !== probe.uid ||
				known.canonicalAgentDir !== probe.agentDir ||
				known.environmentId !== probe.environmentId
			)
				throw new Error("Remote identity changed for an existing saved target; a new alias cannot rebind it");
		}
		const bound = record.binding;
		if (!bound) return;
		if (
			probe.uid !== bound.uid ||
			probe.agentDir !== bound.canonicalAgentDir ||
			probe.environmentId !== bound.environmentId
		)
			throw new Error("Remote identity changed: UID or data directory differs");
		if (bound.target && !targetEquals(bound.target, probe.target))
			throw new Error("Remote identity changed: effective SSH hostname, port or user differs");
		if (
			this.approvedTarget &&
			(this.approvedTarget.recordId !== record.connectionId ||
				this.approvedTarget.generation !== this.generation ||
				!targetEquals(this.approvedTarget.target, probe.target))
		)
			throw new Error("Remote target changed after confirmation");
	}
	private async probeRemote(
		record: RemoteConnectionRecord,
		signal: AbortSignal,
	): Promise<SshPreflight | NodePreparation> {
		let probe: SshPreflight | undefined;
		try {
			const current = await preflightSsh(record.alias, signal);
			checkSshRequirements(current);
			probe = current;
		} catch (error) {
			if (!message(error).startsWith("NODE_REQUIRED:")) throw error;
		}
		signal.throwIfAborted();
		if (probe) {
			await this.checkIdentity(record, probe, signal);
			return probe;
		}
		const host = await probeSshBootstrapHost(record.alias, signal);
		await this.checkIdentity(record, host, signal);
		const artifact = managedNodeArtifact(host.arch);
		const node = await resolveSshNode(host, signal, artifact);
		return node ? this.probePreparedNode(record, host, node, signal) : { host, artifact };
	}
	private async probePreparedNode(
		record: RemoteConnectionRecord,
		host: SshBootstrapHost,
		node: string,
		signal: AbortSignal,
	): Promise<SshPreflight> {
		const probe = await preflightSsh(record.alias, signal, node);
		checkSshRequirements(probe);
		if (
			maintenanceIdentityKey(probe) !== maintenanceIdentityKey(host) ||
			probe.home !== host.home ||
			probe.arch !== host.arch ||
			Boolean(probe.agentDataExists) !== host.agentDataExists
		)
			throw new Error("Remote identity changed during Node preparation");
		await this.checkIdentity(record, probe, signal);
		return probe;
	}
	private async prepareNode(
		record: RemoteConnectionRecord,
		{ host, artifact }: NodePreparation,
		manifest: RuntimeManifest,
		generation: number,
		signal: AbortSignal,
	): Promise<SshPreflight> {
		this.phase(generation, "preparingNode");
		const archive = await this.distribution.download(artifact, signal, () => {
			if (this.current(generation)) this.phase(generation, "downloadingNode");
		});
		await this.authorizeIntent(signal);
		this.phase(generation, "preparingNode");
		const stage = await stageSshManagedNode(host, artifact, archive, signal, (phase) => {
			if (this.current(generation))
				this.phase(generation, phase === "uploading" ? "uploadingNode" : "installingNode");
		});
		try {
			this.phase(generation, "installingNode");
			const probe = await this.probePreparedNode(record, host, stage.node, signal);
			if (!this.current(generation)) throw new Error("SSH connection cancelled");
			this.update({
				...this.status,
				runtimeUpdate: {
					fromReleaseId: probe.service?.releaseId ?? probe.installedReleaseId,
					toReleaseId: manifest.releaseId,
				},
			});
			this.checkVersion(probe, manifest);
			const owner = probe.service?.controller;
			if (owner && owner.clientTag !== this.clientTag)
				throw new Error("BUSY: Remote runtime is controlled by another desktop");
			const key = maintenanceIdentityKey(probe);
			if (probe.ownerReleased !== true && this.unconfirmedStops.has(key))
				throw new Error("Remote service stop is unconfirmed; verify ownership release before installation");
			if (probe.serviceState !== "running" && !isRemoteServiceStopped(probe))
				throw new Error("Runtime owner may be active but unreachable; verify ownership before installation");
			await this.authorizeIntent(signal);
			const node = await stage.publish(signal);
			return await this.probePreparedNode(record, host, node, signal);
		} finally {
			await stage.dispose();
		}
	}
	async confirmTarget(command: RemoteTokenCommand): Promise<RemoteConnectionStatus> {
		await this.ensure();
		const record = this.assert(command);
		const pending = this.status.targetConfirmation;
		if (
			!pending ||
			pending.token !== command.token ||
			this.status.connectionId !== record.connectionId ||
			!this.current(command.generation)
		)
			throw new Error("SSH target confirmation expired");
		this.approvedTarget = {
			recordId: record.connectionId,
			generation: command.generation,
			target: pending.target,
		};
		this.update({ ...this.status, state: "connecting", targetConfirmation: undefined });
		return this.run(record, command.generation, false);
	}
	async installAndConnect(_command: RemoteTokenCommand): Promise<RemoteConnectionStatus> {
		throw new Error("Installation confirmation expired; connect to install or upgrade automatically");
	}
	private phase(generation: number, phase: RemoteConnectionPhase): void {
		if (!this.current(generation)) throw new Error("SSH connection cancelled");
		this.update({ ...this.status, phase });
	}
	private checkVersion(probe: SshPreflight, manifest: RuntimeManifest): boolean {
		const versions = [probe.installedReleaseId];
		if (probe.installed && !probe.installedReleaseId) throw new Error("Invalid installed runtime version");
		if (probe.serviceState === "running") {
			if (!probe.service?.releaseId) throw new Error("Invalid running runtime version");
			if (probe.service.releaseId !== `v${probe.service.runtimeVersion}`)
				throw new Error("Incompatible runtime release identity and running version");
			versions.push(probe.service.releaseId);
		}
		for (const release of versions) {
			if (!release) continue;
			const order = compareRuntimeReleaseIds(release, manifest.releaseId);
			if (order > 0)
				throw new Error(
					`NEWER_RUNTIME: Remote ${release} is newer than desktop runtime ${manifest.releaseId}; update the desktop application`,
				);
			if (order === 0 && release !== manifest.releaseId)
				throw new Error("Incompatible runtime release identity with equal version precedence");
		}
		return probe.serviceState === "running"
			? probe.service?.releaseId === manifest.releaseId
			: probe.installed && probe.installedReleaseId === manifest.releaseId;
	}
	private async upgradeRuntime(
		record: RemoteConnectionRecord,
		initial: SshPreflight,
		manifest: RuntimeManifest,
		generation: number,
		signal: AbortSignal,
	): Promise<SshPreflight> {
		const key = maintenanceIdentityKey(initial);
		if (this.unconfirmedStops.has(key))
			throw new Error("Remote service stop is unconfirmed; verify ownership release before installation");
		const artifact = manifest.artifacts[initial.arch as "arm64" | "x64"];
		const metadata = {
			...artifact,
			releaseId: manifest.releaseId,
			protocol: manifest.protocol,
			arch: initial.arch,
		};
		const fresh = async () => {
			const probe = await preflightSsh(record.alias, signal, initial.node);
			if (!this.current(generation)) throw new Error("SSH connection cancelled");
			checkSshRequirements(probe);
			await this.checkIdentity(record, probe, signal);
			if (!this.current(generation)) throw new Error("SSH connection cancelled");
			if (
				maintenanceIdentityKey(probe) !== key ||
				probe.home !== initial.home ||
				probe.node !== initial.node ||
				probe.nodeVersion !== initial.nodeVersion
			)
				throw new Error("Remote identity changed during runtime preparation");
			this.update({ ...this.status, preflight: probe });
			return probe;
		};
		this.phase(generation, "preparing");
		const existing = await this.distribution.inspect(initial, metadata, signal);
		let archive: string | undefined;
		if (!existing) {
			archive = await this.distribution.download(artifact, signal, () => {
				if (this.current(generation)) this.phase(generation, "downloading");
			});
		}
		for (let attempt = 0; attempt < 3; attempt++) {
			let probe = await fresh();
			if (this.checkVersion(probe, manifest)) return probe;
			await this.authorizeIntent(signal);
			if (probe.serviceState === "running") {
				this.phase(generation, "stoppingService");
				this.unconfirmedStops.add(key);
				let outcome: "stopped" | "changed";
				try {
					outcome = await this.distribution.stop(probe, signal, this.clientTag);
				} catch (error) {
					if (sshFailureKind(error) === "busy" || message(error).includes("STOP_NOT_SENT"))
						this.unconfirmedStops.delete(key);
					throw error;
				}
				this.unconfirmedStops.delete(key);
				if (outcome === "changed") continue;
				probe = await fresh();
				if (this.checkVersion(probe, manifest)) return probe;
			}
			if (!isRemoteServiceStopped(probe))
				throw new Error("Runtime owner may be active but unreachable; verify ownership before installation");
			this.phase(generation, existing ? "installing" : "preparing");
			const selected = await this.distribution.select(probe, metadata, signal);
			if (!selected) {
				if (!archive) throw new Error("Prepared runtime package disappeared; retry the connection");
				this.phase(generation, "uploading");
				await this.distribution.install(probe, archive, metadata, signal, (phase) => {
					if (this.current(generation)) this.phase(generation, phase);
				});
			}
			probe = await fresh();
			if (!this.checkVersion(probe, manifest))
				throw new Error("Remote installation result is unconfirmed; check the target before retrying");
			return probe;
		}
		throw new Error("Remote runtime kept changing during maintenance; retry the connection");
	}
	private run(
		record: RemoteConnectionRecord,
		generation: number,
		automatic: boolean,
	): Promise<RemoteConnectionStatus> {
		return this.trackWork(generation, this.performRun(record, generation, automatic));
	}
	private async performRun(
		record: RemoteConnectionRecord,
		generation: number,
		automatic: boolean,
	): Promise<RemoteConnectionStatus> {
		let connection: SshRuntimeConnection | undefined;
		let environment: EnvironmentRef | undefined;
		let closed = false;
		const signal = this.controller?.signal;
		if (!signal || !this.current(generation)) return this.status;
		try {
			await this.closing;
			await this.authorizeIntent(signal);
			this.phase(generation, "checkingVersion");
			const result = await this.probeRemote(record, signal);
			if (!this.current(generation)) return this.status;
			if (record.binding && !record.binding.target && !this.approvedTarget) {
				if (automatic) throw new Error("Saved SSH target requires manual identity confirmation");
				return this.update({
					...this.status,
					state: "disconnected",
					phase: undefined,
					targetConfirmation: {
						token: randomUUID(),
						target: "host" in result ? result.host.target : result.target,
					},
				});
			}
			const manifest = await this.distribution.manifest();
			if (!this.current(generation)) return this.status;
			let probe =
				"host" in result ? await this.prepareNode(record, result, manifest, generation, signal) : result;
			if (!this.current(generation)) return this.status;
			const maintenanceKey = maintenanceIdentityKey(probe);
			if (probe.ownerReleased === true) this.unconfirmedStops.delete(maintenanceKey);
			this.update({
				...this.status,
				phase: "checkingVersion",
				preflight: probe,
				stopUnconfirmed: this.unconfirmedStops.has(maintenanceKey),
				runtimeUpdate: {
					fromReleaseId: probe.service?.releaseId ?? probe.installedReleaseId,
					toReleaseId: manifest.releaseId,
				},
			});
			const matching = this.checkVersion(probe, manifest);
			if (this.unconfirmedStops.has(maintenanceKey))
				throw new Error("Remote service stop is unconfirmed; verify ownership release before connecting");
			if (!matching) probe = await this.upgradeRuntime(record, probe, manifest, generation, signal);
			this.phase(generation, probe.serviceState === "running" ? "attaching" : "starting");
			connection = await SshRuntimeConnection.connect(record.alias, {
				signal,
				expectedReleaseId: manifest.releaseId,
				expectedArtifact: {
					...manifest.artifacts[probe.arch as "arm64" | "x64"],
					releaseId: manifest.releaseId,
					arch: probe.arch,
					protocol: manifest.protocol,
				},
				onPhase: (phase) => {
					if (this.current(generation)) this.phase(generation, phase);
				},
				clientTag: this.clientTag,
				preflight: probe,
				onEvent: (method, payload) => {
					if (!environment || !this.current(generation) || this.status.state !== "connected") return;
					if (method === "onEvent") {
						const source = environment,
							target = connection;
						observeTaskNotification(source, payload as SessionEventEnvelope, async () => {
							if (!this.current(generation)) return undefined;
							const summaries = (await target?.invoke("getLoadedSessions", undefined)) as
								| LoadedSessionSummary[]
								| undefined;
							if (!this.current(generation)) return undefined;
							return summaries?.find(
								(item) => item.meta.sessionId === (payload as SessionEventEnvelope).sessionId,
							)?.meta;
						});
					}
					const definition = SUBSCRIPTION_TABLE[method as keyof typeof SUBSCRIPTION_TABLE];
					if (definition?.scope === "environment")
						sendToRenderer(
							definition.channel,
							payload as SubscriptionPayload<typeof definition.channel>,
							environment,
							{ epoch: this.epoch, generation },
						);
				},
				onClose: () => {
					closed = true;
					if (generation !== this.generation || !this.connection || this.status.state === "stopping") return;
					this.detach?.();
					this.detach = undefined;
					const retired = this.connection;
					this.connection = undefined;
					this.closing = Promise.all([this.closing, retired.disconnect()]).then(() => {});
					if (environment) taskNotificationObserver.detach(environment);
					this.update({
						...this.status,
						state: "error",
						error: "SSH connection closed",
						errorKind: "network",
					});
					this.scheduleRetry();
				},
			});
			const info = connection.info;
			if (
				info.uid !== probe.uid ||
				info.canonicalAgentDir !== probe.agentDir ||
				(probe.environmentId && info.environmentId !== probe.environmentId) ||
				(record.binding &&
					(record.binding.environmentId !== info.environmentId ||
						record.binding.uid !== info.uid ||
						record.binding.canonicalAgentDir !== info.canonicalAgentDir))
			)
				throw new Error("Remote identity changed; existing projects cannot be rebound automatically");
			if (info.releaseId !== manifest.releaseId || info.runtimeVersion !== manifest.runtimeVersion)
				throw new Error("Remote runtime changed during connection; expected the desktop runtime version");
			const target = connection;
			await this.serial(async () => {
				if (!this.current(generation) || closed) throw new Error("Remote connection cancelled");
				const catalog = await this.catalog.bind(record.connectionId, {
					environmentId: info.environmentId,
					uid: info.uid,
					canonicalAgentDir: info.canonicalAgentDir,
					node: probe.node,
					releaseId: info.releaseId,
					target: probe.target,
				});
				this.publishCatalog(catalog);
				const committed = catalog.records.find((item) => item.connectionId === record.connectionId);
				if (committed && probe.ownerReleased === true)
					this.unconfirmedStops.delete(this.maintenanceKey(committed));
				if (!this.current(generation) || closed) throw new Error("Remote connection cancelled");
				const boundEnvironment = {
					kind: "ssh",
					connectionId: record.connectionId,
					environmentId: info.environmentId,
				} as const;
				environment = boundEnvironment;
				// A different runtime cannot execute an operation from the previous instance.
				for (const operation of this.gcGuards(boundEnvironment)) {
					if (operation.operation.instanceId !== info.instanceId)
						this.uncertain.set(operation.id, { ...operation, gcSessionId: undefined });
				}
				this.detach = environmentRouter.attach(
					boundEnvironment,
					{
						invoke: async (method, args) => {
							if (!this.current(generation))
								throw new Error(`${REMOTE_ROUTE_CHANGED} Remote connection changed`);
							const close =
								method === "closeSession"
									? (args as { sessionId: string; intent?: SessionCloseIntent })
									: undefined;
							const gcSessionId = close?.intent === "gc" ? close.sessionId : undefined;
							const gcKey =
								gcSessionId === undefined ? undefined : environmentEntityKey(boundEnvironment, gcSessionId);
							const summaryGuards = method === "getLoadedSessions" ? this.gcGuards(boundEnvironment) : [];
							if (gcKey !== undefined) {
								const guards = this.gcGuards();
								if (
									this.gcInFlight.has(gcKey) ||
									guards.some(
										(operation) =>
											operation.gcSessionId === gcSessionId &&
											sameEnvironment(operation.environment, boundEnvironment),
									) ||
									// Reserve space before dispatch so a guarded receipt never has to be evicted.
									this.gcInFlight.size + guards.length >= MAX_UNCERTAIN_OPERATIONS
								)
									return { closed: false };
								this.gcInFlight.add(gcKey);
							}
							try {
								const result = await target.invoke(method, args);
								if (!this.current(generation))
									throw new Error(`${REMOTE_ROUTE_CHANGED} Remote connection changed`);
								if (summaryGuards.length && this.connection === target)
									this.resolveAbsentGcSessions(summaryGuards, result as LoadedSessionSummary[]);
								if (method === "deleteSession")
									taskNotificationObserver.delete(
										boundEnvironment,
										(args as { sessionId: string }).sessionId,
									);
								if (close && (result as { closed: boolean }).closed)
									taskNotificationObserver.unload(boundEnvironment, close.sessionId);
								return result;
							} catch (error) {
								if (error instanceof RemoteMutationUnknownError)
									this.track(error, boundEnvironment, gcSessionId);
								throw error;
							} finally {
								if (gcKey !== undefined) this.gcInFlight.delete(gcKey);
							}
						},
					},
					{ epoch: this.epoch, generation },
				);
				this.connection = target;
				this.retryCount = 0;
				delete this.failures[record.connectionId];
				this.update({
					state: "connected",
					connectionId: record.connectionId,
					alias: record.alias,
					environment,
					instanceId: info.instanceId,
					preflight: probe,
					runtimeUpdate: this.status.runtimeUpdate,
				});
				this.publishCatalog(await this.catalog.markSuccessful(record.connectionId));
			});
			return this.status;
		} catch (error) {
			if (connection && this.connection === connection) {
				if (environment) taskNotificationObserver.detach(environment);
				this.detach?.();
				this.detach = undefined;
				this.connection = undefined;
			}
			await connection?.disconnect();
			if (!this.current(generation)) return this.status;
			this.fail(error, generation);
			this.scheduleRetry(message(error).includes(`already controlled by ${this.clientTag}`));
			throw error;
		}
	}
	private fail(error: unknown, generation: number): void {
		if (!this.current(generation)) return;
		this.update({
			...this.status,
			state: "error",
			failedPhase: this.status.phase,
			stopUnconfirmed: this.unconfirmedStops.has(maintenanceIdentityKey(this.status.preflight ?? {})),
			phase: undefined,
			installation: undefined,
			targetConfirmation: undefined,
			error: message(error),
			errorKind: identityError(error) ? "identity" : sshFailureKind(error),
		});
	}
	private scheduleRetry(ownBusy = false): void {
		if (!this.autoConnect || this.retryCount >= 5 || (!ownBusy && this.status.errorKind !== "network"))
			return;
		const delay = ownBusy ? 22_000 : Math.min(1000 * 2 ** this.retryCount, 16_000);
		this.retryCount++;
		const command = this.command();
		this.update({ ...this.status, state: "reconnecting", retryAt: Date.now() + delay });
		this.retryTimer = setTimeout(() => {
			this.retryTimer = undefined;
			if (this.autoConnect && command.generation === this.generation)
				void this.start(command, "retry").catch(() => {});
		}, delay);
	}
	async startAutoConnect(authorize: () => Promise<void>): Promise<void> {
		this.authorize = authorize;
		await this.ensure();
		const { lastSuccessfulConnectionId } = this.catalog.snapshot();
		if (lastSuccessfulConnectionId)
			await this.start(
				{ epoch: this.epoch, generation: this.generation, connectionId: lastSuccessfulConnectionId },
				"startup",
			).catch(() => {});
	}
	stopService(command: RemoteRecordCommand): Promise<RemoteConnectionStatus> {
		return this.trackWork(command.generation, this.stop(command));
	}
	private async stop(command: RemoteRecordCommand): Promise<RemoteConnectionStatus> {
		await this.ensure();
		const { target, generation } = await this.serial(() => {
			this.assert(command);
			if (
				command.connectionId !== this.status.connectionId ||
				!this.connection ||
				this.status.state !== "connected"
			)
				throw new Error("Connect before explicitly stopping the service");
			this.autoConnect = false;
			const target = this.connection;
			this.update({ ...this.status, state: "stopping" });
			return { target, generation: this.generation };
		});
		try {
			await target.stopService();
			return await this.serial(async () => {
				if (generation !== this.generation) return this.status;
				this.clearTransport();
				await this.closing;
				this.unconfirmedStops.delete(this.maintenanceKey(this.catalog.record(command.connectionId)));
				this.release();
				return this.update({ ...this.status, serviceStopped: true, stopUnconfirmed: false });
			});
		} catch (error) {
			await this.serial(async () => {
				if (generation !== this.generation) return;
				this.unconfirmedStops.add(this.maintenanceKey(this.catalog.record(command.connectionId)));
				this.clearTransport();
				await this.closing;
				this.release();
				this.update({
					...this.status,
					state: "error",
					stopUnconfirmed: true,
					errorKind: "other",
					error:
						"Remote service stop is unconfirmed; verify ownership release before installing or starting another version",
				});
			});
			throw error;
		}
	}
	async authGuide(environment: EnvironmentRef) {
		await this.ensure();
		const record = this.catalog
			.snapshot()
			.records.find(
				(item) =>
					item.connectionId === (environment.kind === "ssh" ? environment.connectionId : "") &&
					item.binding?.environmentId === (environment.kind === "ssh" ? environment.environmentId : ""),
			);
		if (!record?.binding?.node)
			throw new Error(
				"Check and connect this environment before requesting authentication maintenance instructions",
			);
		return {
			...remoteAuthGuide(record.alias, record.binding.node, record.binding.releaseId),
			agentDir: record.binding.canonicalAgentDir,
		};
	}
	private gcGuards(environment?: EnvironmentRef): UncertainRemoteOperation[] {
		return [...this.uncertain.values()].filter(
			(operation) =>
				operation.gcSessionId !== undefined &&
				(!environment || sameEnvironment(operation.environment, environment)),
		);
	}
	private resolveAbsentGcSessions(
		guards: UncertainRemoteOperation[],
		summaries: LoadedSessionSummary[],
	): void {
		const loaded = new Set(summaries.map((summary) => summary.meta.sessionId));
		let changed = false;
		// A read can only verify guards that already existed when it was requested.
		for (const { id } of guards) {
			const current = this.uncertain.get(id);
			if (current?.gcSessionId === undefined || loaded.has(current.gcSessionId)) continue;
			this.uncertain.set(id, { ...current, gcSessionId: undefined });
			changed = true;
		}
		if (changed) this.update(this.status);
	}
	private track(error: RemoteMutationUnknownError, environment: EnvironmentRef, gcSessionId?: string): void {
		const reference = error.operation;
		const id = `${reference.instanceId}:${reference.epoch}:${reference.sequence}`;
		// An old transport can report an unknown result after its replacement has already attached.
		if (
			gcSessionId !== undefined &&
			this.status.environment &&
			sameEnvironment(this.status.environment, environment) &&
			this.connection &&
			this.connection.info.instanceId !== reference.instanceId
		)
			gcSessionId = undefined;
		this.uncertain.set(id, {
			id,
			environment,
			operation: reference,
			createdAt: error.createdAt,
			...(gcSessionId !== undefined && { gcSessionId }),
		});
		if (this.uncertain.size > MAX_UNCERTAIN_OPERATIONS) {
			// GC admission reserves space for its receipt. Evict only operations that do not veto GC.
			const oldest = [...this.uncertain.values()].find((operation) => operation.gcSessionId === undefined);
			if (oldest) this.uncertain.delete(oldest.id);
			this.operationsTruncated = true;
		}
		this.update(this.status);
	}
	async checkOperation(id: string): Promise<MutationReceipt> {
		const record = this.uncertain.get(id),
			target = this.connection,
			generation = this.generation;
		if (!record) return { state: "unknown" };
		if (
			!target ||
			this.status.state !== "connected" ||
			!this.status.environment ||
			!sameEnvironment(record.environment, this.status.environment)
		)
			throw new Error("Reconnect to the original environment before checking the remote operation");
		const receipt = await target.queryReceipt(record.operation);
		const current = this.uncertain.get(id);
		if (current) {
			const terminal =
				receipt.state === "succeeded" || receipt.state === "failed" || receipt.state === "rejected";
			this.uncertain.set(id, {
				...current,
				receipt,
				gcSessionId: terminal ? undefined : current.gcSessionId,
			});
			if (generation === this.generation || (terminal && current.gcSessionId !== undefined))
				this.update(this.status);
		}
		return receipt;
	}
	dismissOperation(id: string): void {
		if (this.uncertain.get(id)?.gcSessionId !== undefined) return;
		this.uncertain.delete(id);
		this.update(this.status);
	}
}

export const remoteConnectionManager = new RemoteConnectionManager();

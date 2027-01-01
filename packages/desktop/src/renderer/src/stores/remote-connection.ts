import {
	type EnvironmentApi,
	type EnvironmentRef,
	environmentEntityKey,
	environmentKey,
	type RemoteAddCommand,
	type RemoteCatalogSnapshot,
	type RemoteConnectionStatus,
	type RemoteRecordCommand,
	type RemoteRemoveCommand,
	type RemoteStartupAutoConnectCommand,
	type RemoteTokenCommand,
	type SshPreflight,
	sameEnvironment,
} from "@percho/shared";
import { create } from "zustand";
import { getPi } from "../api";
import { getExecutionApi } from "../environment-api";
import { registerEnvironment, setEnvironmentAttached } from "../environment-registry";
import { flushDailyDirectories, rememberDailyDirectory } from "../lib/daily";
import { errText } from "../lib/error-text";
import {
	connectedRemoteStatuses,
	MISSING_STATUS,
	statusForConnection,
	statusForEnvironment,
} from "../lib/remote-connection-status";
import { reportRemoteDiagnostic } from "../lib/remote-diagnostics";
import { trackProjectTrustRequest, useInteractionStore } from "./interactions";
import { beginProjectAddition, canRestoreProject, restoreProject } from "./project-visibility";
import { useProjectsStore } from "./projects";
import { pauseEnvironmentEvents } from "./session-event-boundary";
import {
	claimActivation,
	currentUserIntentToken,
	isLatestActivation,
	isLatestUserIntent,
	noteUserIntent,
	subscribeNavigation,
} from "./session-navigation";
import {
	invalidateEnvironmentModelLoads,
	invalidateEnvironmentSessions,
	synchronizeEnvironmentSessions,
	useSessionsStore,
} from "./sessions";
import { getSettingsStore, invalidateRemoteSettings, useSettingsStore } from "./settings";
import { pushToast } from "./toasts";

export interface RemoteProjectEntry {
	environment: NonNullable<RemoteConnectionStatus["environment"]>;
	alias: string | undefined;
	isConnected: (status: RemoteConnectionStatus) => boolean;
	listDirectories: (path?: string) => ReturnType<EnvironmentApi["listProjectDirectories"]>;
	submit: (
		path: string,
		options?: { selectedDirectory?: boolean; onTrustHandoff?: () => void },
	) => Promise<"directory-changed" | undefined>;
	cancelValidation: () => void;
}

/** Session recovery for one environment's current SSH attachment. */
export type RemoteSessionRecovery =
	| { environment: EnvironmentRef; state: "recovering"; error?: string }
	| { environment: EnvironmentRef; state: "ready" }
	| { environment: EnvironmentRef; state: "failed"; error: string };

export {
	connectedRemoteStatuses,
	statusForConnection,
	statusForEnvironment,
} from "../lib/remote-connection-status";

const EMPTY_RECOVERIES: ReadonlyMap<string, RemoteSessionRecovery> = new Map();

interface RemoteConnectionStore {
	status: RemoteConnectionStatus;
	/** Compatibility projection for scalar consumers. Scope by environment for new consumers. */
	sessionRecovery: RemoteSessionRecovery | null;
	sessionRecoveries: ReadonlyMap<string, RemoteSessionRecovery>;
	catalog: RemoteCatalogSnapshot;
	lastChecks: Readonly<Record<string, SshPreflight>>;
	getLastCheck: (connectionId: string) => SshPreflight | undefined;
	acceptCatalog: (catalog: RemoteCatalogSnapshot) => void;
	refreshCatalog: () => Promise<void>;
	setStartupAutoConnect: (command: RemoteStartupAutoConnectCommand) => Promise<void>;
	capture: (id?: string) => RemoteRecordCommand;
	add: (alias: string, observation?: Omit<RemoteAddCommand, "alias">) => Promise<string>;
	reconnect: (cmd: RemoteRecordCommand) => Promise<void>;
	confirmTarget: (cmd: RemoteTokenCommand) => Promise<void>;
	resetCatalog: (token: string) => Promise<void>;
	checkOperation: (id: string) => Promise<void>;
	dismissOperation: (id: string) => Promise<void>;
	install: (cmd: RemoteTokenCommand) => Promise<void>;
	prepareInstall: (cmd: RemoteRecordCommand) => Promise<void>;
	connect: (id: string) => Promise<void>;
	preflight: (cmd: RemoteRecordCommand) => Promise<void>;
	forget: (cmd: RemoteRemoveCommand) => Promise<void>;
	disconnect: (cmd: RemoteRecordCommand) => Promise<void>;
	stopService: (cmd: RemoteRecordCommand) => Promise<void>;
	beginProjectEntry: (connectionId?: string) => RemoteProjectEntry;
	accept: (status: RemoteConnectionStatus) => void;
}
export function recoveryForEnvironment(
	state: Pick<RemoteConnectionStore, "status" | "sessionRecovery"> &
		Partial<Pick<RemoteConnectionStore, "sessionRecoveries">>,
	environment: EnvironmentRef,
): RemoteSessionRecovery | null {
	if (statusForEnvironment(state.status, environment).state !== "connected") return null;
	if (state.status.connections) return state.sessionRecoveries?.get(environmentKey(environment)) ?? null;
	const recovery = state.sessionRecovery;
	return recovery && sameEnvironment(recovery.environment, environment) ? recovery : null;
}

export function isRemoteProjectReady(
	state: Parameters<typeof recoveryForEnvironment>[0],
	environment: EnvironmentRef,
): boolean {
	const recovery = recoveryForEnvironment(state, environment);
	if (recovery) return recovery.state === "ready";
	// Scalar snapshots predate explicit per-attachment readiness.
	return !state.status.connections && statusForEnvironment(state.status, environment).state === "connected";
}

export function readyRemoteProjectStatuses(state: Parameters<typeof recoveryForEnvironment>[0]) {
	return connectedRemoteStatuses(state.status).filter(
		(status): status is RemoteConnectionStatus & { environment: RemoteProjectEntry["environment"] } =>
			!!status.environment && isRemoteProjectReady(state, status.environment),
	);
}

let projectAttempt = 0;
let releaseForegroundProject: (() => void) | undefined;
const registrations = new Map<string, () => void>();
const synchronizations = new Map<string, { retry?: ReturnType<typeof setTimeout> }>();

function cancelSynchronization(environment: EnvironmentRef): void {
	const key = environmentKey(environment);
	clearTimeout(synchronizations.get(key)?.retry);
	synchronizations.delete(key);
}

function sameAttachment(left: RemoteConnectionStatus, right: RemoteConnectionStatus): boolean {
	return (
		left.state === "connected" &&
		right.state === "connected" &&
		left.generation === right.generation &&
		left.instanceId === right.instanceId
	);
}

function invalidateAttachment(environment: EnvironmentRef): void {
	cancelSynchronization(environment);
	invalidateEnvironmentModelLoads(environment);
	invalidateRemoteSettings(environment);
}

function projectedRecovery(
	status: RemoteConnectionStatus,
	recoveries: ReadonlyMap<string, RemoteSessionRecovery>,
): RemoteSessionRecovery | null {
	return status.state === "connected" && status.environment
		? (recoveries.get(environmentKey(status.environment)) ?? null)
		: null;
}

function updateRecovery(recovery: RemoteSessionRecovery): void {
	const key = environmentKey(recovery.environment);
	useRemoteConnectionStore.setState((state) => {
		const sessionRecoveries = new Map(state.sessionRecoveries).set(key, recovery);
		return {
			sessionRecoveries,
			sessionRecovery: projectedRecovery(state.status, sessionRecoveries),
		};
	});
}

function startSynchronization(environment: EnvironmentRef, generation: number): void {
	const key = environmentKey(environment);
	const sync: { retry?: ReturnType<typeof setTimeout> } = {};
	synchronizations.set(key, sync);
	const current = () =>
		synchronizations.get(key) === sync &&
		statusForEnvironment(useRemoteConnectionStore.getState().status, environment).state === "connected";
	const attempt = async (token: number, retry: number): Promise<void> => {
		try {
			await synchronizeEnvironmentSessions(environment, token, () => {
				if (!current()) return;
				updateRecovery({ environment, state: "ready" });
				if (retry > 0) void reportRemoteDiagnostic("sync-recovered", environment);
			});
		} catch (error) {
			if (!current()) return;
			// Keep mutations paused until a fresh summary succeeds. Disconnect cancels the retry.
			const detail = error instanceof Error ? error.message : String(error);
			const delay = Math.min(1000 * 2 ** Math.min(retry, 4), 10_000);
			pauseEnvironmentEvents(environment, "syncFailed");
			if (retry === 0) void reportRemoteDiagnostic("sync-failed", environment);
			sync.retry = setTimeout(() => {
				sync.retry = undefined;
				if (!current()) return;
				const next = invalidateEnvironmentSessions(environment, "syncFailed");
				updateRecovery({ environment, state: "recovering", error: detail });
				void attempt(next, retry + 1);
			}, delay);
			updateRecovery({ environment, state: "failed", error: detail });
		}
	};
	void attempt(generation, 0);
}
const EMPTY_CHECKS: Readonly<Record<string, SshPreflight>> = Object.freeze({});

export const useRemoteConnectionStore = create<RemoteConnectionStore>((set, get) => ({
	lastChecks: EMPTY_CHECKS,
	getLastCheck: (id) => get().lastChecks[id],
	status: MISSING_STATUS,
	sessionRecovery: null,
	sessionRecoveries: EMPTY_RECOVERIES,
	catalog: { epoch: "", revision: -1, records: [], lastSuccessfulConnectionId: null },
	acceptCatalog: (catalog) => {
		const current = get().catalog;
		if (current.epoch && catalog.epoch !== current.epoch) return;
		if (catalog.revision <= current.revision) return;
		for (const record of catalog.records) {
			if (!record.binding) continue;
			const environment: EnvironmentRef = {
				kind: "ssh",
				connectionId: record.connectionId,
				environmentId: record.binding.environmentId,
			};
			const agentDir = record.binding.canonicalAgentDir.replace(/\/+$/, "");
			rememberDailyDirectory(environmentEntityKey(environment, `${agentDir}/daily`));
		}
		const checks = get().lastChecks;
		const ids = new Set(catalog.records.map((record) => record.connectionId));
		const retained = Object.entries(checks).filter(([id]) => ids.has(id));
		const lastChecks =
			retained.length === Object.keys(checks).length
				? checks
				: retained.length
					? Object.fromEntries(retained)
					: EMPTY_CHECKS;
		set({ catalog, lastChecks });
	},
	refreshCatalog: async () => {
		get().acceptCatalog(await getPi().remoteGetCatalog());
	},
	setStartupAutoConnect: async (command) => {
		get().acceptCatalog(await getPi().remoteSetStartupAutoConnect(command));
	},
	capture: (id) => remoteCommand(get(), id),
	accept: (status) => {
		const previous = get().status;
		if (previous.epoch && status.epoch !== previous.epoch) return;
		if (get().catalog.epoch && status.epoch && status.epoch !== get().catalog.epoch) return;
		if (status.revision <= previous.revision) return;
		// A snapshot can change several rows at once. Invalidate only attachments that ended.
		for (const attached of connectedRemoteStatuses(previous)) {
			const environment = attached.environment;
			if (!environment) continue;
			const next = statusForEnvironment(status, environment);
			if (sameAttachment(attached, next)) continue;
			invalidateAttachment(environment);
			if (next.state !== "connected") invalidateEnvironmentSessions(environment, "offline");
		}

		let lastChecks = get().lastChecks;
		const catalog = get().catalog;
		const records = status.connections ? Object.values(status.connections) : [status];
		const sessionRecoveries = new Map<string, RemoteSessionRecovery>();
		const recoveries: Array<{ environment: EnvironmentRef; token: number; restarted: boolean }> = [];
		const environments = new Map<string, { environment: EnvironmentRef; attached: boolean }>();
		for (const record of records) {
			const environment = record.environment;
			const id = record.connectionId ?? environment?.connectionId;
			if (
				id &&
				record.preflight &&
				lastChecks[id] !== record.preflight &&
				(catalog.revision < 0 || catalog.records.some((saved) => saved.connectionId === id))
			) {
				lastChecks = { ...lastChecks, [id]: record.preflight };
			}
			if (!environment) continue;
			const key = environmentKey(environment);
			const attached = record.state === "connected";
			// Favorites do not register a live environment. Keep an observed identity so
			// cached project groups stay visible while that attachment is offline.
			if (attached || registrations.has(key)) environments.set(key, { environment, attached });
			if (!attached) continue;
			const before = statusForEnvironment(previous, environment);
			if (sameAttachment(before, record)) {
				const retained = recoveryForEnvironment(get(), environment);
				if (retained) sessionRecoveries.set(key, retained);
				continue;
			}
			const token = invalidateEnvironmentSessions(environment);
			sessionRecoveries.set(key, { environment, state: "recovering" });
			const update = record.runtimeUpdate ?? before.runtimeUpdate;
			const upgraded = update && update.fromReleaseId !== update.toReleaseId;
			const restarted =
				!upgraded && !!before.instanceId && !!record.instanceId && before.instanceId !== record.instanceId;
			recoveries.push({ environment, token, restarted });
		}
		// Install event subscriptions after their receive gates, before starting baseline reads.
		for (const [key, unregister] of registrations) {
			if (environments.has(key)) continue;
			unregister();
			registrations.delete(key);
		}
		for (const [key, { environment, attached }] of environments) {
			if (registrations.has(key)) setEnvironmentAttached(environment, attached);
			else registrations.set(key, registerEnvironment(environment));
		}
		set({
			status,
			lastChecks,
			sessionRecoveries,
			sessionRecovery: projectedRecovery(status, sessionRecoveries),
		});
		for (const { environment, token, restarted } of recoveries) {
			if (restarted) pushToast("warning", "remote.restarted");
			startSynchronization(environment, token);
			void useProjectsStore.getState().load(environment);
			void useSessionsStore.getState().loadModels(environment, "reconnect");
			void getSettingsStore(environment)
				.getState()
				.loadModelPrefs()
				.catch(() => {});
		}
	},
	checkOperation: async (id) => {
		await getPi().remoteCheckOperation({ operationId: id });
	},
	dismissOperation: async (id) => {
		await getPi().remoteDismissOperation({ operationId: id });
	},
	add: async (alias, observation) => {
		const { catalog, status } = get();
		const epoch = observation?.epoch ?? (status.epoch || catalog.epoch);
		if (
			!epoch ||
			status.generation === undefined ||
			catalog.revision < 0 ||
			(status.epoch && catalog.epoch !== status.epoch)
		)
			throw new Error("Remote connection state is unavailable");
		try {
			const result = await getPi().remoteAdd({
				epoch,
				generation: observation?.generation ?? status.generation,
				catalogRevision: observation?.catalogRevision ?? catalog.revision,
				alias,
			});
			get().acceptCatalog(result.catalog);
			return result.connectionId;
		} catch (error) {
			await get().refreshCatalog();
			throw error;
		}
	},
	resetCatalog: async (token) => {
		const epoch = get().catalog.epoch;
		if (!epoch) throw new Error("Remote connection state is unavailable");
		get().acceptCatalog(await getPi().remoteResetCatalog({ epoch, token }));
	},
	preflight: async (cmd) => {
		try {
			await getPi().remotePreflight(cmd);
		} finally {
			get().accept(await getPi().remoteGetStatus());
		}
	},
	forget: async (cmd) => {
		await flushDailyDirectories();
		get().acceptCatalog(await getPi().remoteForget(cmd));
	},
	install: async (cmd) => {
		get().accept(await getPi().remoteInstall(cmd));
	},
	confirmTarget: async (cmd) => {
		get().accept(await getPi().remoteConfirmTarget(cmd));
	},
	prepareInstall: async (cmd) => {
		get().accept(await getPi().remotePrepareInstall(cmd));
	},
	connect: async (id) => {
		get().accept(await getPi().remoteConnect(get().capture(id)));
	},
	reconnect: async (cmd) => {
		get().accept(await getPi().remoteReconnect(cmd));
	},
	stopService: async (cmd) => {
		get().accept(await getPi().remoteStopService(cmd));
	},
	disconnect: async (cmd) => {
		get().accept(await getPi().remoteDisconnect(cmd));
	},
	beginProjectEntry: (connectionId) => {
		const { status, catalog } = get();
		const available = connectionId ? [] : readyRemoteProjectStatuses(get());
		if (available.length > 1) throw new Error("Select a remote environment first");
		const target = connectionId ? statusForConnection(status, connectionId) : available[0];
		const environment = target?.environment;
		if (target?.state !== "connected" || !environment)
			throw new Error("Connect the remote environment first");
		if (!isRemoteProjectReady(get(), environment)) throw new Error("Remote sessions are not ready");
		const epoch = status.epoch;
		const management = useSettingsStore.getState().remoteManagement;
		const intent = beginProjectAddition();
		noteUserIntent();
		const userIntent = currentUserIntentToken();
		const navigation = claimActivation();
		const attempt = ++projectAttempt;
		releaseForegroundProject?.();
		let cancelled = false;
		let handedOff = false;
		const isConnected = (latest: RemoteConnectionStatus) =>
			latest.epoch === epoch && sameAttachment(target, statusForEnvironment(latest, environment));
		const assertAvailable = () => {
			const state = get();
			if (!isConnected(state.status)) throw new Error("Connect the remote environment first");
			if (!isRemoteProjectReady(state, environment)) throw new Error("Remote sessions are not ready");
		};
		const current = () => {
			const state = get();
			return (
				!cancelled &&
				attempt === projectAttempt &&
				isLatestUserIntent(userIntent) &&
				isLatestActivation(navigation) &&
				useSettingsStore.getState().remoteManagement === management &&
				isConnected(state.status) &&
				isRemoteProjectReady(state, environment)
			);
		};
		return {
			environment,
			alias:
				target.alias ??
				catalog.records.find((record) => record.connectionId === environment.connectionId)?.alias,
			isConnected,
			listDirectories: async (path) => {
				assertAvailable();
				const directories = await getExecutionApi(environment).listProjectDirectories(
					path === undefined ? {} : { path },
				);
				assertAvailable();
				return directories;
			},
			cancelValidation: () => {
				// After the handoff the trust response, not the picker, owns the decision.
				if (!handedOff) cancelled = true;
			},
			submit: async (path, options) => {
				if (handedOff || !current()) return;
				if (!path.startsWith("/")) throw new Error("Enter an absolute remote project directory");
				const api = getExecutionApi(environment);
				const canonical = await api.validateProjectDirectory({ path });
				const cwd = environmentEntityKey(environment, canonical);
				const valid = () => current() && canRestoreProject(cwd, intent);
				if (!valid()) return;
				if (options?.selectedDirectory && canonical !== path) return "directory-changed";
				handedOff = true;
				const invalidate = () => {
					if (!valid()) release();
				};
				const offSettings = useSettingsStore.subscribe(invalidate);
				const offConnection = useRemoteConnectionStore.subscribe(invalidate);
				const offNavigation = subscribeNavigation(invalidate);
				const release = () => {
					if (releaseForegroundProject !== release) return;
					releaseForegroundProject = undefined;
					offSettings();
					offConnection();
					offNavigation();
					useInteractionStore.getState().setTrustTarget(null);
				};
				releaseForegroundProject = release;
				let trusted: boolean;
				let stopTracking: (() => void) | undefined;
				try {
					const target = { cwd };
					useInteractionStore.getState().setTrustTarget(target);
					if (!valid()) return;
					options?.onTrustHandoff?.();
					if (!valid()) return;
					stopTracking = trackProjectTrustRequest(target);
					trusted = await api.ensureProjectTrust({ cwd: canonical });
				} finally {
					stopTracking?.();
					release();
				}
				if (!trusted || !valid() || !(await restoreProject(cwd, intent))) return;
				// Accepted restoration still lands if a newer navigation only superseded activation.
				useProjectsStore.getState().addKnownProject(cwd);
				if (!valid()) return;
				useSettingsStore.getState().setOpen(false);
				useProjectsStore.getState().select(cwd);
				useSessionsStore.getState().activateNewSessionDraftForCwd(cwd, environment);
			},
		};
	},
}));

function remoteCommand(store: RemoteConnectionStore, id?: string): RemoteRecordCommand {
	const { status, catalog } = store;
	const connectionId = id ?? status.connectionId ?? status.environment?.connectionId;
	const epoch = status.epoch || catalog.epoch;
	if (
		!connectionId ||
		!catalog.records.some((record) => record.connectionId === connectionId) ||
		!epoch ||
		(status.epoch && catalog.epoch && status.epoch !== catalog.epoch)
	)
		throw new Error("Remote connection state is unavailable");
	const generation = status.connections
		? Object.hasOwn(status.connections, connectionId)
			? statusForConnection(status, connectionId).generation
			: 0
		: status.generation;
	if (generation === undefined) throw new Error("Remote connection state is unavailable");
	return { epoch, generation, connectionId };
}

export function initRemoteConnectionBridge(): () => void {
	const offCatalog = getPi().onRemoteCatalog((catalog) =>
		useRemoteConnectionStore.getState().acceptCatalog(catalog),
	);
	const off = getPi().onRemoteConnectionStatus((status) =>
		useRemoteConnectionStore.getState().accept(status),
	);
	let disposed = false;
	void getPi()
		.remoteGetCatalog()
		.then((catalog) => {
			if (!disposed) useRemoteConnectionStore.getState().acceptCatalog(catalog);
		})
		.catch((error) => {
			if (!disposed && useRemoteConnectionStore.getState().catalog.revision < 0)
				useRemoteConnectionStore.setState((state) => ({
					catalog: { ...state.catalog, error: errText(error) },
				}));
		});
	void getPi()
		.remoteGetStatus()
		.then((status) => {
			if (!disposed) useRemoteConnectionStore.getState().accept(status);
		})
		.catch((error) => {
			if (!disposed && useRemoteConnectionStore.getState().status.revision < 0)
				useRemoteConnectionStore.setState((state) => ({
					status: { ...state.status, state: "error", error: errText(error) },
				}));
		});
	return () => {
		disposed = true;
		off();
		offCatalog();
		projectAttempt++;
		releaseForegroundProject?.();
		const { status } = useRemoteConnectionStore.getState();
		for (const { environment } of connectedRemoteStatuses(status)) {
			if (!environment) continue;
			invalidateAttachment(environment);
			invalidateEnvironmentSessions(environment, "offline");
		}
		for (const unregister of registrations.values()) unregister();
		registrations.clear();
		useRemoteConnectionStore.setState({
			status: MISSING_STATUS,
			sessionRecovery: null,
			sessionRecoveries: EMPTY_RECOVERIES,
		});
	};
}

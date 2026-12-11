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
	type RemoteSwitchCommand,
	type RemoteTokenCommand,
	type SshPreflight,
} from "@percho/shared";
import { create } from "zustand";
import { getPi } from "../api";
import { getExecutionApi } from "../environment-api";
import { registerEnvironment } from "../environment-registry";
import { flushDailyDirectories, rememberDailyDirectory } from "../lib/daily";
import { errText } from "../lib/error-text";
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
	resolveVerifiedUnloads,
	synchronizeEnvironmentSessions,
	useSessionsStore,
} from "./sessions";
import { invalidateRemoteModelCatalog, useSettingsStore } from "./settings";
import { pushToast } from "./toasts";

export interface RemoteProjectEntry {
	alias: string | undefined;
	isConnected: (status: RemoteConnectionStatus) => boolean;
	listDirectories: (path?: string) => ReturnType<EnvironmentApi["listProjectDirectories"]>;
	submit: (
		path: string,
		options?: { selectedDirectory?: boolean; onTrustHandoff?: () => void },
	) => Promise<"directory-changed" | undefined>;
	cancelValidation: () => void;
}

/** Session recovery of the current SSH generation; null when no SSH link is connected. */
export type RemoteSessionRecovery =
	| { environment: EnvironmentRef; state: "recovering"; error?: string }
	| { environment: EnvironmentRef; state: "ready" }
	| { environment: EnvironmentRef; state: "failed"; error: string };

interface RemoteConnectionStore {
	status: RemoteConnectionStatus;
	sessionRecovery: RemoteSessionRecovery | null;
	catalog: RemoteCatalogSnapshot;
	lastChecks: Readonly<Record<string, SshPreflight>>;
	getLastCheck: (connectionId: string) => SshPreflight | undefined;
	acceptCatalog: (catalog: RemoteCatalogSnapshot) => void;
	refreshCatalog: () => Promise<void>;
	setStartupAutoConnect: (command: RemoteStartupAutoConnectCommand) => Promise<void>;
	capture: (id?: string) => RemoteRecordCommand;
	add: (alias: string, observation?: Omit<RemoteAddCommand, "alias">) => Promise<string>;
	reconnect: (cmd: RemoteRecordCommand) => Promise<void>;
	switchConnection: (cmd: RemoteSwitchCommand) => Promise<void>;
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
let projectAttempt = 0;
let releaseForegroundProject: (() => void) | undefined;
let registered: string | undefined;
let unregister: (() => void) | undefined;
let synchronizationEpoch = 0;
let synchronizationRetry: ReturnType<typeof setTimeout> | undefined;
function cancelSynchronization(): void {
	synchronizationEpoch++;
	clearTimeout(synchronizationRetry);
	synchronizationRetry = undefined;
}
function startSynchronization(
	environment: NonNullable<RemoteConnectionStatus["environment"]>,
	generation: number,
): void {
	const epoch = synchronizationEpoch;
	const current = () => {
		const status = useRemoteConnectionStore.getState().status;
		return (
			epoch === synchronizationEpoch &&
			status.state === "connected" &&
			status.environment &&
			environmentKey(status.environment) === environmentKey(environment)
		);
	};
	const attempt = async (token: number, retry: number): Promise<void> => {
		try {
			await synchronizeEnvironmentSessions(environment, token, () => {
				if (!current()) return;
				useRemoteConnectionStore.setState({ sessionRecovery: { environment, state: "ready" } });
				if (retry > 0) void reportRemoteDiagnostic("sync-recovered", environment);
			});
		} catch (error) {
			if (!current()) return;
			// Keep mutations paused until a fresh summary succeeds. Disconnect cancels the retry.
			const detail = error instanceof Error ? error.message : String(error);
			const delay = Math.min(1000 * 2 ** Math.min(retry, 4), 10_000);
			pauseEnvironmentEvents(environment, "syncFailed");
			if (retry === 0) void reportRemoteDiagnostic("sync-failed", environment);
			synchronizationRetry = setTimeout(() => {
				synchronizationRetry = undefined;
				if (!current()) return;
				const next = invalidateEnvironmentSessions(environment, "syncFailed");
				useRemoteConnectionStore.setState({
					sessionRecovery: { environment, state: "recovering", error: detail },
				});
				void attempt(next, retry + 1);
			}, delay);
			useRemoteConnectionStore.setState({
				sessionRecovery: { environment, state: "failed", error: detail },
			});
		}
	};
	void attempt(generation, 0);
}
const EMPTY_CHECKS: Readonly<Record<string, SshPreflight>> = Object.freeze({});

export const useRemoteConnectionStore = create<RemoteConnectionStore>((set, get) => ({
	lastChecks: EMPTY_CHECKS,
	getLastCheck: (id) => get().lastChecks[id],
	status: { revision: -1, state: "disconnected" },
	sessionRecovery: null,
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
		const environment = status.environment;
		const changedEnvironment =
			!!previous.environment &&
			(!environment || environmentKey(previous.environment) !== environmentKey(environment));
		const needsSynchronization =
			environment &&
			status.state === "connected" &&
			(previous.state !== "connected" ||
				changedEnvironment ||
				previous.instanceId !== status.instanceId ||
				previous.generation !== status.generation);
		if (previous.state === "connected" && (status.state !== "connected" || needsSynchronization)) {
			if (previous.environment) {
				invalidateEnvironmentModelLoads(previous.environment);
				invalidateRemoteModelCatalog(previous.environment);
			}
		}
		if (status.state !== "connected" || needsSynchronization) cancelSynchronization();
		if (!environment && registered) {
			unregister?.();
			unregister = undefined;
			registered = undefined;
		}
		if (environment && environmentKey(environment) !== registered) {
			unregister?.();
			unregister = registerEnvironment(environment);
			registered = environmentKey(environment);
		}
		if (
			previous.environment &&
			previous.state === "connected" &&
			(status.state !== "connected" || changedEnvironment)
		)
			invalidateEnvironmentSessions(previous.environment, "offline");
		const id = status.connectionId;
		const catalog = get().catalog;
		let lastChecks = get().lastChecks;
		if (
			id &&
			status.preflight &&
			(catalog.revision < 0 || catalog.records.some((record) => record.connectionId === id))
		) {
			lastChecks = { ...lastChecks, [id]: status.preflight };
		}
		const recovery = needsSynchronization
			? { environment, token: invalidateEnvironmentSessions(environment) }
			: null;
		resolveVerifiedUnloads(status.operations);
		set({
			status,
			lastChecks,
			sessionRecovery: recovery
				? { environment: recovery.environment, state: "recovering" }
				: status.state === "connected" && environment
					? get().sessionRecovery
					: null,
		});
		if (recovery) {
			const update = status.runtimeUpdate ?? previous.runtimeUpdate;
			const upgraded = update && update.fromReleaseId !== update.toReleaseId;
			if (!upgraded && previous.instanceId && status.instanceId && previous.instanceId !== status.instanceId)
				pushToast("warning", "remote.restarted");
			startSynchronization(recovery.environment, recovery.token);
			void useProjectsStore.getState().load(recovery.environment);
			void useSessionsStore.getState().loadModels(recovery.environment, "reconnect");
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
	switchConnection: async (cmd) => {
		get().accept(await getPi().remoteSwitch(cmd));
	},
	stopService: async (cmd) => {
		get().accept(await getPi().remoteStopService(cmd));
	},
	disconnect: async (cmd) => {
		get().accept(await getPi().remoteDisconnect(cmd));
	},
	beginProjectEntry: (connectionId) => {
		const { status, catalog } = get();
		const { environment, epoch, generation, instanceId } = status;
		if (
			status.state !== "connected" ||
			!environment ||
			(connectionId && status.connectionId !== connectionId)
		)
			throw new Error("Connect the remote environment first");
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
			latest.state === "connected" &&
			latest.epoch === epoch &&
			latest.generation === generation &&
			latest.instanceId === instanceId &&
			!!latest.environment &&
			environmentKey(latest.environment) === environmentKey(environment);
		const current = () =>
			!cancelled &&
			attempt === projectAttempt &&
			isLatestUserIntent(userIntent) &&
			isLatestActivation(navigation) &&
			useSettingsStore.getState().remoteManagement === management &&
			isConnected(get().status);
		return {
			alias:
				status.alias ??
				catalog.records.find((record) => record.connectionId === environment.connectionId)?.alias,
			isConnected,
			listDirectories: async (path) => {
				if (!isConnected(get().status)) throw new Error("Connect the remote environment first");
				return getExecutionApi(environment).listProjectDirectories(path === undefined ? {} : { path });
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
	const connectionId = id ?? status.connectionId;
	const epoch = status.epoch || catalog.epoch;
	if (
		!connectionId ||
		!catalog.records.some((record) => record.connectionId === connectionId) ||
		!epoch ||
		status.generation === undefined ||
		(status.epoch && catalog.epoch && status.epoch !== catalog.epoch)
	)
		throw new Error("Remote connection state is unavailable");
	return { epoch, generation: status.generation, connectionId };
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
		cancelSynchronization();
		off();
		offCatalog();
	};
}

import type {
	BuiltinCapabilityInfo,
	CatalogPackage,
	CatalogPackageType,
	InstalledPackageInfo,
	PackageInventory,
	PackageUpdateResult,
} from "@percho/shared";
import {
	type EnvironmentRef,
	environmentKey,
	environmentRef,
	isExactPackageVersion,
	isNewerVersion,
	LOCAL_ENVIRONMENT,
	npmSourceToPackageName,
	REMOTE_OUTCOME_UNKNOWN,
	updatableNpmPackageName,
} from "@percho/shared";
import { create, useStore } from "zustand";
import { getExecutionApi } from "../environment-api";
import { useEnvironment } from "../environment-context";
import { getEnvironments } from "../environment-registry";
import {
	isPackageUpdatePending,
	PACKAGE_CONNECTION_UNAVAILABLE,
	type PackageUpdateState,
	type PackageUpdateTarget,
	packageUpdateKey,
} from "../lib/package-updates";
import { useRemoteConnectionStore } from "./remote-connection";
import { getSettingsStore, useLocalSettingsStore } from "./settings";

type UnknownWrite = { error: string; operationId?: string };
interface CatalogStore {
	extensionsTab: "browse" | "loaded" | "builtin";
	setExtensionsTab: (tab: CatalogStore["extensionsTab"]) => void;
	selectedProjectPath: string | null;
	setSelectedProjectPath: (path: string | null) => void;
	inventory: PackageInventory | null;
	inventoryLoading: boolean;
	inventoryError: string | null;
	refreshInventory: () => Promise<void>;
	builtins: BuiltinCapabilityInfo[] | null;
	builtinsLoading: boolean;
	builtinsError: string | null;
	refreshBuiltins: () => Promise<void>;
	catalogQuery: string;
	catalogType: "" | CatalogPackageType;
	catalogPackages: CatalogPackage[];
	catalogTotal: number;
	catalogPage: number;
	catalogLoading: boolean;
	catalogLoadingMore: boolean;
	catalogError: string | null;
	catalogSeq: number;
	setCatalogQuery: (query: string) => void;
	setCatalogType: (type: "" | CatalogPackageType) => void;
	searchCatalog: (append?: boolean) => Promise<void>;
	installingNames: Record<string, true>;
	installErrors: Record<string, string>;
	installUnknown: Record<string, UnknownWrite>;
	installCatalogPackage: (name: string) => Promise<void>;
	reconcileInstall: (name: string) => Promise<void>;
	packageUpdateStates: Record<string, PackageUpdateState>;
	updatingBatch: boolean;
	removingSources: Record<string, true>;
	removeErrors: Record<string, string>;
	removeConfiguredPackage: (pkg: InstalledPackageInfo) => Promise<void>;
	reconcileRemoval: (pkg: InstalledPackageInfo) => Promise<void>;
	updateConfiguredPackage: (pkg: InstalledPackageInfo, targetVersion: string) => Promise<void>;
	updatePackages: (targets: PackageUpdateTarget[]) => Promise<void>;
	packageUpdates: Record<string, { latest: string; checkedAt: number }>;
	checkUpdates: () => Promise<void>;
}

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
function createCatalogStore(environment: EnvironmentRef) {
	return create<CatalogStore>((set, get) => {
		let inventorySeq = 0;
		let builtinsSeq = 0;
		let updatesRequest: { names: string[]; promise: Promise<void> } | undefined;
		let catalogDebounceTimer: ReturnType<typeof setTimeout> | undefined;
		const scheduleCatalogSearch = () => {
			clearTimeout(catalogDebounceTimer);
			catalogDebounceTimer = setTimeout(() => void get().searchCatalog(false), 300);
		};
		const captureContext = () => {
			const projectPath = get().selectedProjectPath;
			const remote = getEnvironments().find((entry) => environmentKey(entry) === environmentKey(environment));
			const original = useRemoteConnectionStore.getState().status;
			return {
				projectPath,
				isConnected: () => {
					if (environment.kind === "local") return true;
					const current = useRemoteConnectionStore.getState().status;
					return (
						!!remote &&
						getEnvironments().includes(remote) &&
						original.state === "connected" &&
						current.state === "connected" &&
						!!current.environment &&
						environmentKey(current.environment) === environmentKey(environment) &&
						current.generation === original.generation &&
						current.instanceId === original.instanceId &&
						current.epoch === original.epoch
					);
				},
			};
		};
		const unknownWrite = (error: unknown): UnknownWrite => {
			const details = message(error);
			const operations =
				useRemoteConnectionStore
					.getState()
					.status.operations?.filter(
						(op) => environmentKey(op.environment) === environmentKey(environment),
					) ?? [];
			const matched = operations.filter((op) => details.endsWith(`(${op.id})`));
			const operation = matched.length === 1 ? matched[0] : undefined;
			return { error: details, ...(operation ? { operationId: operation.id } : {}) };
		};
		const receiptFor = (unknown: UnknownWrite) => {
			const matching =
				useRemoteConnectionStore
					.getState()
					.status.operations?.filter(
						(op) =>
							environmentKey(op.environment) === environmentKey(environment) &&
							(unknown.operationId ? op.id === unknown.operationId : unknown.error.endsWith(`(${op.id})`)),
					) ?? [];
			return matching.length === 1 ? matching[0]?.receipt : undefined;
		};
		const currentPackage = (pkg: InstalledPackageInfo) => {
			const { inventory, inventoryError, inventoryLoading } = get();
			if (
				!inventory ||
				inventoryError ||
				inventoryLoading ||
				(pkg.scope === "user" ? inventory.userError : !inventory.project || inventory.project.error)
			)
				return undefined;
			return inventory.packages.find(
				(entry) => entry.id === pkg.id && entry.scope === pkg.scope && entry.source === pkg.source,
			);
		};
		const isManageable = (pkg: InstalledPackageInfo) =>
			pkg.kind === "package" &&
			pkg.status !== "conflict" &&
			pkg.declarations.length === 1 &&
			(pkg.scope === "user" || !!get().selectedProjectPath);
		const refreshAfter = async (context: ReturnType<typeof captureContext>, includesUser: boolean) => {
			if (!context.isConnected() || (!includesUser && get().selectedProjectPath !== context.projectPath))
				return;
			await get().refreshInventory();
			if (context.isConnected())
				void getSettingsStore(environment).getState().refreshAfterMutation("packages");
		};
		const performUpdate = async (
			target: PackageUpdateTarget,
			context: ReturnType<typeof captureContext>,
			previous?: PackageUpdateState,
		): Promise<PackageUpdateResult | undefined> => {
			const pkg = target.package;
			const key = packageUpdateKey(pkg);
			const old = previous ?? get().packageUpdateStates[key];
			const setUpdate = (state: PackageUpdateState) =>
				set((s) => ({ packageUpdateStates: { ...s.packageUpdateStates, [key]: state } }));
			if (old?.status === "unknown") {
				if (old.operation === "remove") return undefined;
				const originalTarget = old.targetVersion ?? target.targetVersion;
				const receipt = receiptFor(old);
				if (
					!context.isConnected() ||
					!receipt ||
					!["succeeded", "failed", "rejected"].includes(receipt.state)
				) {
					setUpdate(old);
					if (environment.kind === "ssh") useLocalSettingsStore.getState().openRemoteManagement(environment);
					return undefined;
				}
				try {
					const inventory = await getExecutionApi(environment).getPackageInventory(
						pkg.scope === "project" && context.projectPath ? { projectPath: context.projectPath } : {},
					);
					const actual = inventory.packages.find((entry) => entry.id === pkg.id && entry.scope === pkg.scope);
					if (
						!context.isConnected() ||
						(pkg.scope === "user" ? inventory.userError : !inventory.project || inventory.project.error) ||
						actual?.status !== "installed" ||
						!actual.installedVersion ||
						!isExactPackageVersion(actual.installedVersion)
					)
						return undefined;
					if (!isNewerVersion(originalTarget, actual.installedVersion)) {
						const result: PackageUpdateResult = {
							status: "skipped",
							from: actual.installedVersion,
							to: actual.installedVersion,
						};
						setUpdate({ status: "finished", result });
						return result;
					}
					// A terminal failure plus a verified old version permits a later explicit retry.
					if (receipt.state !== "succeeded") {
						const result: PackageUpdateResult = {
							status: "failed",
							stage: "before-install",
							error: old.error,
						};
						setUpdate({ status: "finished", result });
						return result;
					}
				} catch {
					/* Remain unknown until both receipt and installation are confirmed. */
				}
				setUpdate(old);
				return undefined;
			}
			if (!context.isConnected())
				return { status: "failed", stage: "context", error: PACKAGE_CONNECTION_UNAVAILABLE };
			setUpdate({ status: "updating" });
			try {
				const result = await getExecutionApi(environment).updatePackage({
					source: pkg.source,
					scope: pkg.scope,
					targetVersion: target.targetVersion,
					...(pkg.scope === "project" && context.projectPath ? { projectPath: context.projectPath } : {}),
				});
				setUpdate({ status: "finished", result });
				return result;
			} catch (error) {
				if (environment.kind === "ssh" && message(error).includes(REMOTE_OUTCOME_UNKNOWN)) {
					setUpdate({
						status: "unknown",
						...unknownWrite(error),
						operation: "update",
						targetVersion: target.targetVersion,
					});
					return undefined;
				}
				const result: PackageUpdateResult = { status: "failed", stage: "context", error: message(error) };
				setUpdate({ status: "finished", result });
				return result;
			}
		};
		return {
			extensionsTab: "browse",
			setExtensionsTab: (extensionsTab) => set({ extensionsTab }),
			selectedProjectPath: null,
			inventory: null,
			inventoryLoading: false,
			inventoryError: null,
			builtins: null,
			builtinsLoading: false,
			builtinsError: null,
			setSelectedProjectPath: (path) => {
				if (path === get().selectedProjectPath) return;
				set({ selectedProjectPath: path, inventory: null, inventoryError: null });
				void get()
					.refreshInventory()
					.then(() => {
						if (get().selectedProjectPath === path && get().extensionsTab === "loaded")
							void get().checkUpdates();
					});
			},
			refreshInventory: async () => {
				const seq = ++inventorySeq;
				const context = captureContext();
				const projectPath = get().selectedProjectPath;
				set({ inventoryLoading: true, inventoryError: null });
				try {
					const inventory = await getExecutionApi(environment).getPackageInventory(
						projectPath ? { projectPath } : {},
					);
					if (seq === inventorySeq) {
						if (context.isConnected()) set({ inventory, inventoryLoading: false });
						else set({ inventoryLoading: false, inventoryError: PACKAGE_CONNECTION_UNAVAILABLE });
					}
				} catch (error) {
					if (seq === inventorySeq) set({ inventoryLoading: false, inventoryError: message(error) });
				}
			},
			refreshBuiltins: async () => {
				const seq = ++builtinsSeq;
				const context = captureContext();
				set({ builtinsLoading: true, builtinsError: null });
				try {
					const builtins = await getExecutionApi(environment).getBuiltinCapabilities({});
					if (seq === builtinsSeq) {
						if (context.isConnected()) set({ builtins, builtinsLoading: false });
						else set({ builtinsLoading: false, builtinsError: PACKAGE_CONNECTION_UNAVAILABLE });
					}
				} catch (error) {
					if (seq === builtinsSeq) set({ builtinsLoading: false, builtinsError: message(error) });
				}
			},
			catalogQuery: "",
			catalogType: "",
			catalogPackages: [],
			catalogTotal: 0,
			catalogPage: 0,
			catalogLoading: false,
			catalogLoadingMore: false,
			catalogError: null,
			catalogSeq: 0,
			setCatalogQuery: (catalogQuery) => {
				set({ catalogQuery });
				scheduleCatalogSearch();
			},
			setCatalogType: (catalogType) => {
				set({ catalogType });
				scheduleCatalogSearch();
			},
			searchCatalog: async (append = false) => {
				const { catalogQuery, catalogType, catalogPage, catalogSeq } = get();
				const page = append ? catalogPage + 1 : 1;
				const seq = catalogSeq + 1;
				const context = captureContext();
				set(
					append
						? { catalogSeq: seq, catalogLoadingMore: true, catalogError: null }
						: { catalogSeq: seq, catalogLoading: true, catalogError: null },
				);
				try {
					const result = await getExecutionApi(environment).searchCatalog({
						query: catalogQuery,
						type: catalogType,
						page,
					});
					if (get().catalogSeq !== seq) return;
					if (!context.isConnected()) {
						set({
							catalogLoading: false,
							catalogLoadingMore: false,
							catalogError: PACKAGE_CONNECTION_UNAVAILABLE,
						});
						return;
					}
					set((state) => ({
						catalogPackages: append ? [...state.catalogPackages, ...result.packages] : result.packages,
						catalogTotal: result.total,
						catalogPage: result.page,
						catalogLoading: false,
						catalogLoadingMore: false,
					}));
				} catch (error) {
					if (get().catalogSeq === seq)
						set({ catalogLoading: false, catalogLoadingMore: false, catalogError: message(error) });
				}
			},
			installingNames: {},
			installErrors: {},
			installUnknown: {},
			installCatalogPackage: async (name) => {
				const { inventory, inventoryLoading, inventoryError } = get();
				if (
					!inventory ||
					inventoryLoading ||
					inventoryError ||
					inventory.userError ||
					inventory.project?.error ||
					get().installingNames[name] ||
					get().installUnknown[name] ||
					inventory.packages.some((pkg) => npmSourceToPackageName(pkg.source) === name)
				)
					return;
				const context = captureContext();
				if (!context.isConnected()) return;
				set((s) => {
					const installErrors = { ...s.installErrors };
					delete installErrors[name];
					return { installingNames: { ...s.installingNames, [name]: true }, installErrors };
				});
				try {
					await getExecutionApi(environment).installPackage({ name });
					await refreshAfter(context, true);
					void get().checkUpdates();
				} catch (error) {
					if (environment.kind === "ssh" && message(error).includes(REMOTE_OUTCOME_UNKNOWN)) {
						set((s) => ({ installUnknown: { ...s.installUnknown, [name]: unknownWrite(error) } }));
					} else {
						set((s) => ({ installErrors: { ...s.installErrors, [name]: message(error) } }));
						await refreshAfter(context, true);
					}
				} finally {
					set((s) => {
						const installingNames = { ...s.installingNames };
						delete installingNames[name];
						return { installingNames };
					});
				}
			},
			reconcileInstall: async (name) => {
				const unknown = get().installUnknown[name];
				if (!unknown) return;
				const context = captureContext();
				const receipt = receiptFor(unknown);
				if (
					!context.isConnected() ||
					!receipt ||
					!["succeeded", "failed", "rejected"].includes(receipt.state)
				)
					return;
				try {
					const inventory = await getExecutionApi(environment).getPackageInventory({});
					if (!context.isConnected() || inventory.userError) return;
					const found = inventory.packages.find(
						(pkg) => pkg.scope === "user" && npmSourceToPackageName(pkg.source) === name,
					);
					if ((found && found.status !== "installed") || (!found && receipt.state === "succeeded")) return;
					set((s) => {
						const installUnknown = { ...s.installUnknown };
						delete installUnknown[name];
						return { installUnknown };
					});
					await refreshAfter(context, true);
				} catch {
					/* Keep unknown. */
				}
			},
			packageUpdateStates: {},
			updatingBatch: false,
			removingSources: {},
			removeErrors: {},
			packageUpdates: {},
			removeConfiguredPackage: async (pkg) => {
				const context = captureContext();
				const key = packageUpdateKey(pkg);
				const state = get().packageUpdateStates[key];
				const actual = currentPackage(pkg);
				if (
					!actual ||
					!isManageable(actual) ||
					!context.isConnected() ||
					isPackageUpdatePending(state) ||
					state?.status === "unknown" ||
					get().removingSources[key]
				)
					return;
				set((s) => {
					const removeErrors = { ...s.removeErrors };
					delete removeErrors[key];
					const packageUpdateStates = { ...s.packageUpdateStates };
					delete packageUpdateStates[key];
					return {
						removingSources: { ...s.removingSources, [key]: true },
						removeErrors,
						packageUpdateStates,
					};
				});
				try {
					await getExecutionApi(environment).removePackage({
						source: pkg.source,
						scope: pkg.scope,
						...(pkg.scope === "project" && context.projectPath ? { projectPath: context.projectPath } : {}),
					});
					await refreshAfter(context, pkg.scope === "user");
				} catch (error) {
					if (environment.kind === "ssh" && message(error).includes(REMOTE_OUTCOME_UNKNOWN)) {
						set((s) => ({
							packageUpdateStates: {
								...s.packageUpdateStates,
								[key]: { status: "unknown", ...unknownWrite(error), operation: "remove" },
							},
						}));
					} else {
						set((s) => ({ removeErrors: { ...s.removeErrors, [key]: message(error) } }));
						await refreshAfter(context, pkg.scope === "user");
					}
				} finally {
					set((s) => {
						const removingSources = { ...s.removingSources };
						delete removingSources[key];
						return { removingSources };
					});
				}
			},
			reconcileRemoval: async (pkg) => {
				const context = captureContext();
				const key = packageUpdateKey(pkg);
				const state = get().packageUpdateStates[key];
				if (state?.status !== "unknown" || state.operation !== "remove" || !context.isConnected()) return;
				const receipt = receiptFor(state);
				if (!receipt || !["succeeded", "failed", "rejected"].includes(receipt.state)) return;
				try {
					const inventory = await getExecutionApi(environment).getPackageInventory(
						pkg.scope === "project" && context.projectPath ? { projectPath: context.projectPath } : {},
					);
					if (
						!context.isConnected() ||
						(pkg.scope === "user" ? inventory.userError : !inventory.project || inventory.project.error)
					)
						return;
					const found = inventory.packages.some((entry) => entry.id === pkg.id && entry.scope === pkg.scope);
					if (found && receipt.state === "succeeded") return;
					set((s) => {
						const packageUpdateStates = { ...s.packageUpdateStates };
						delete packageUpdateStates[key];
						return { packageUpdateStates };
					});
					await refreshAfter(context, pkg.scope === "user");
				} catch {
					/* Keep unknown until the facts can be confirmed. */
				}
			},
			updateConfiguredPackage: async (pkg, targetVersion) => {
				const context = captureContext();
				const key = packageUpdateKey(pkg);
				const state = get().packageUpdateStates[key];
				const actual = currentPackage(pkg);
				if (
					!actual ||
					!isManageable(actual) ||
					actual.status !== "installed" ||
					!pkg.installedVersion ||
					!updatableNpmPackageName(pkg.source) ||
					!isExactPackageVersion(targetVersion) ||
					(state?.status !== "unknown" && !isNewerVersion(targetVersion, pkg.installedVersion)) ||
					isPackageUpdatePending(state) ||
					get().removingSources[key]
				)
					return;
				const result = await performUpdate({ package: { ...pkg }, targetVersion }, context);
				if (result && !(result.status === "failed" && result.stage === "context"))
					await refreshAfter(context, pkg.scope === "user");
			},
			updatePackages: async (targets) => {
				if (get().updatingBatch) return;
				const context = captureContext();
				const previousStates = get().packageUpdateStates;
				const unique = new Map<string, PackageUpdateTarget>();
				for (const target of targets) {
					const key = packageUpdateKey(target.package);
					if (!unique.has(key))
						unique.set(key, { package: { ...target.package }, targetVersion: target.targetVersion });
				}
				const snapshot = [...unique.values()].filter(({ package: pkg, targetVersion }) => {
					const key = packageUpdateKey(pkg);
					const state = previousStates[key];
					const actual = currentPackage(pkg);
					return (
						!!actual &&
						isManageable(actual) &&
						actual.status === "installed" &&
						!!pkg.installedVersion &&
						!!updatableNpmPackageName(pkg.source) &&
						isExactPackageVersion(targetVersion) &&
						(state?.status === "unknown" || isNewerVersion(targetVersion, pkg.installedVersion)) &&
						!isPackageUpdatePending(state) &&
						!get().removingSources[key]
					);
				});
				if (!snapshot.length) return;
				set((s) => ({
					updatingBatch: true,
					packageUpdateStates: {
						...s.packageUpdateStates,
						...Object.fromEntries(
							snapshot.map(({ package: pkg }) => {
								const key = packageUpdateKey(pkg);
								const previous = previousStates[key];
								return [key, previous?.status === "unknown" ? previous : { status: "waiting" as const }];
							}),
						),
					},
				}));
				let stopped: "interrupted" | "failed" | undefined;
				let invalidContext = false;
				try {
					for (const target of snapshot) {
						const key = packageUpdateKey(target.package);
						if (!context.isConnected()) stopped = "interrupted";
						if (stopped) {
							const previous = previousStates[key];
							const reason = stopped;
							set((s) => ({
								packageUpdateStates: {
									...s.packageUpdateStates,
									[key]: previous?.status === "unknown" ? previous : { status: "not-run", reason },
								},
							}));
							continue;
						}
						const result = await performUpdate(target, context, previousStates[key]);
						invalidContext = result?.status === "failed" && result.stage === "context";
						if (!result) stopped = "interrupted";
						else if (
							result.status === "unchanged" ||
							(result.status === "failed" && result.stage !== "before-install")
						)
							stopped = "failed";
					}
					if (!invalidContext)
						await refreshAfter(
							context,
							snapshot.some(({ package: pkg }) => pkg.scope === "user"),
						);
				} finally {
					set({ updatingBatch: false });
				}
			},
			checkUpdates: async () => {
				const names = [
					...new Set(
						(get().inventory?.packages ?? []).flatMap((p) => {
							const name = npmSourceToPackageName(p.source);
							return name ? [name] : [];
						}),
					),
				].filter((name) => {
					const updates = get().packageUpdates;
					const cached = Object.hasOwn(updates, name) ? updates[name] : undefined;
					return !cached || Date.now() - cached.checkedAt >= 5 * 60_000;
				});
				if (!names.length) return;
				if (updatesRequest) {
					const pending = updatesRequest;
					await pending.promise;
					if (names.some((name) => !pending.names.includes(name))) await get().checkUpdates();
					return;
				}
				const context = captureContext();
				const request = Promise.resolve().then(async () => {
					try {
						const list = await getExecutionApi(environment).checkPackageUpdates({ names });
						if (!context.isConnected()) return;
						const checkedAt = Date.now();
						const entries = list
							.filter((p) => p.latest)
							.map((p) => [p.name, { latest: p.latest, checkedAt }]);
						if (entries.length)
							set((s) => ({ packageUpdates: { ...s.packageUpdates, ...Object.fromEntries(entries) } }));
					} catch {
						/* Retry on a later explicit check. */
					} finally {
						if (updatesRequest?.promise === request) updatesRequest = undefined;
					}
				});
				updatesRequest = { names, promise: request };
				return request;
			},
		};
	});
}
const stores = new Map<string, ReturnType<typeof createCatalogStore>>();
export function getCatalogStore(reference: EnvironmentRef = LOCAL_ENVIRONMENT) {
	const environment = environmentRef(reference);
	const key = environmentKey(environment);
	let store = stores.get(key);
	if (!store) {
		store = createCatalogStore(environment);
		stores.set(key, store);
	}
	return store;
}
const localStore = getCatalogStore();
export const useLocalCatalogStore = localStore;
function useBoundCatalogStore<T = CatalogStore>(selector?: (state: CatalogStore) => T): T {
	const store = getCatalogStore(useEnvironment());
	return useStore(store, selector ?? ((state) => state as unknown as T));
}
export const useCatalogStore = Object.assign(useBoundCatalogStore, localStore);

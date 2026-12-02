import {
	type BuiltinCapabilityInfo,
	type CatalogPackage,
	environmentEntityRef,
	environmentKey,
	type InstalledPackageInfo,
	isNewerVersion,
	isSubagentPackage,
	NPM_NOT_FOUND_SENTINEL,
	npmSourceToPackageName,
	type SessionCatalogProject,
	sameEnvironment,
	updatableNpmPackageName,
} from "@percho/shared";
import { useEffect, useMemo, useRef, useState } from "react";
import { getExecutionApi } from "../../../environment-api";
import { useEnvironment } from "../../../environment-context";
import { useT } from "../../../i18n";
import {
	isPackageUpdatePending,
	PACKAGE_CONNECTION_UNAVAILABLE,
	packageUpdateKey,
} from "../../../lib/package-updates";
import { getCatalogStore, useCatalogStore } from "../../../stores/catalog";
import { useProjectVisibilityStore } from "../../../stores/project-visibility";
import { deriveProjects, useProjectsStore } from "../../../stores/projects";
import { useRemoteConnectionStore } from "../../../stores/remote-connection";
import { useSessionCatalogStore } from "../../../stores/session-catalog";
import { DetailDrawer } from "./DetailDrawer";
import { useRuntimeSnapshot } from "./useRuntimeSnapshot";

type Detail =
	| { kind: "installed"; pkg: InstalledPackageInfo }
	| { kind: "builtin"; pkg: BuiltinCapabilityInfo }
	| { kind: "catalog"; pkg: CatalogPackage };
const EMPTY_PROJECTS: readonly SessionCatalogProject[] = [];
const grid = "grid grid-cols-[repeat(auto-fill,280px)] gap-4";
const card =
	"flex h-[224px] w-[280px] min-w-0 flex-col overflow-hidden rounded-xl bg-surface p-4 shadow-soft";
const action = "rounded-lg px-2 py-1 text-ui-12 font-medium text-ink-dim hover:bg-hover disabled:opacity-40";

export function ExtensionsPanel() {
	const t = useT();
	const errorMessage = (error: string | undefined) => {
		if (error === PACKAGE_CONNECTION_UNAVAILABLE) return t("settings.extensions.card.connectionUnavailable");
		if (error?.includes(NPM_NOT_FOUND_SENTINEL)) return t("settings.extensions.npmNotFound");
		return error;
	};
	const environment = useEnvironment();
	const tab = useCatalogStore((s) => s.extensionsTab);
	const setTab = useCatalogStore((s) => s.setExtensionsTab);
	const inventory = useCatalogStore((s) => s.inventory);
	const inventoryLoading = useCatalogStore((s) => s.inventoryLoading);
	const inventoryError = useCatalogStore((s) => s.inventoryError);
	const refreshInventory = useCatalogStore((s) => s.refreshInventory);
	const builtins = useCatalogStore((s) => s.builtins);
	const builtinsLoading = useCatalogStore((s) => s.builtinsLoading);
	const builtinsError = useCatalogStore((s) => s.builtinsError);
	const refreshBuiltins = useCatalogStore((s) => s.refreshBuiltins);
	const project = useCatalogStore((s) => s.selectedProjectPath);
	const setProject = useCatalogStore((s) => s.setSelectedProjectPath);
	const updates = useCatalogStore((s) => s.packageUpdates);
	const states = useCatalogStore((s) => s.packageUpdateStates);
	const removing = useCatalogStore((s) => s.removingSources);
	const removeErrors = useCatalogStore((s) => s.removeErrors);
	const updateOne = useCatalogStore((s) => s.updateConfiguredPackage);
	const updateMany = useCatalogStore((s) => s.updatePackages);
	const remove = useCatalogStore((s) => s.removeConfiguredPackage);
	const reconcileRemoval = useCatalogStore((s) => s.reconcileRemoval);
	const checkUpdates = useCatalogStore((s) => s.checkUpdates);
	const batch = useCatalogStore((s) => s.updatingBatch);
	const catalog = useCatalogStore((s) => s.catalogPackages);
	const catalogQuery = useCatalogStore((s) => s.catalogQuery);
	const catalogType = useCatalogStore((s) => s.catalogType);
	const setCatalogQuery = useCatalogStore((s) => s.setCatalogQuery);
	const setCatalogType = useCatalogStore((s) => s.setCatalogType);
	const catalogLoading = useCatalogStore((s) => s.catalogLoading);
	const catalogLoadingMore = useCatalogStore((s) => s.catalogLoadingMore);
	const catalogError = useCatalogStore((s) => s.catalogError);
	const total = useCatalogStore((s) => s.catalogTotal);
	const page = useCatalogStore((s) => s.catalogPage);
	const searchCatalog = useCatalogStore((s) => s.searchCatalog);
	const installing = useCatalogStore((s) => s.installingNames);
	const installErrors = useCatalogStore((s) => s.installErrors);
	const installUnknown = useCatalogStore((s) => s.installUnknown);
	const reconcileInstall = useCatalogStore((s) => s.reconcileInstall);
	const install = useCatalogStore((s) => s.installCatalogPackage);
	const allSessions = useProjectsStore((s) => s.allSessions);
	const addedProjects = useProjectsStore((s) => s.addedProjects);
	const hiddenProjects = useProjectVisibilityStore((s) => s.hiddenProjects);
	const snapshot = useRuntimeSnapshot(environment, inventory);
	const summaries = useSessionCatalogStore(
		(s) => s.byEnvironment[environmentKey(environment)]?.projects?.projects ?? EMPTY_PROJECTS,
	);
	const projects = useMemo(
		() =>
			deriveProjects({ allSessions, addedProjects, hiddenProjects }, summaries).filter((p) =>
				sameEnvironment(environmentEntityRef(p.cwd).environment, environment),
			),
		[allSessions, addedProjects, hiddenProjects, summaries, environment],
	);
	const [query, setQuery] = useState("");
	const [filter, setFilter] = useState("all");
	const [scope, setScope] = useState("all");
	const [detail, setDetail] = useState<Detail | null>(null);
	const [confirm, setConfirm] = useState(false);
	const [warning, setWarning] = useState(false);
	const [retained, setRetained] = useState<string[]>([]);
	const trustAttempt = useRef(0);
	const currentEnvironment = useRef(environmentKey(environment));
	currentEnvironment.current = environmentKey(environment);
	useEffect(
		() => () => {
			trustAttempt.current++;
		},
		[],
	);
	const checkProjectTrust = async (path: string) => {
		const attempt = ++trustAttempt.current;
		const original = useRemoteConnectionStore.getState().status;
		try {
			const trusted = await getExecutionApi(environment).ensureProjectTrust({ cwd: path });
			const current = useRemoteConnectionStore.getState().status;
			const connected =
				environment.kind === "local" ||
				(original.state === "connected" &&
					!!original.environment &&
					sameEnvironment(original.environment, environment) &&
					current.state === "connected" &&
					original.generation === current.generation &&
					original.instanceId === current.instanceId &&
					original.epoch === current.epoch &&
					!!current.environment &&
					sameEnvironment(current.environment, environment));
			if (
				trusted &&
				connected &&
				attempt === trustAttempt.current &&
				currentEnvironment.current === environmentKey(environment) &&
				getCatalogStore(environment).getState().selectedProjectPath === path
			)
				void refreshInventory();
		} catch {
			// The inventory's existing read error remains visible; a trust check does not repair it.
		}
	};
	const previousFocus = useRef<HTMLElement | null>(null);
	const catalogStarted = useRef(false);
	useEffect(() => {
		void refreshInventory().then(() => {
			if (tab === "loaded") void checkUpdates();
		});
	}, [refreshInventory, checkUpdates, tab]);
	useEffect(() => {
		if (tab === "builtin") void refreshBuiltins();
	}, [tab, refreshBuiltins]);
	useEffect(() => {
		if (tab === "browse" && page === 0 && !catalogLoading && !catalogStarted.current) {
			catalogStarted.current = true;
			void searchCatalog(false);
		}
	}, [tab, page, catalogLoading, searchCatalog]);
	// Project changes invalidate the detail target and its pending confirmation.
	// biome-ignore lint/correctness/useExhaustiveDependencies: reset when the project identity changes
	useEffect(() => {
		setDetail(null);
		setConfirm(false);
		setRetained([]);
	}, [project]);
	const open = (value: Detail) => {
		previousFocus.current = document.activeElement as HTMLElement;
		setConfirm(false);
		setWarning(false);
		setDetail(value);
	};
	const changeFilter = (value: string) => {
		setFilter(value);
		setRetained([]);
	};
	const packagesByKey = new Map<string, InstalledPackageInfo>();
	for (const pkg of inventory?.packages ?? []) {
		const key = packageUpdateKey(pkg);
		if (!packagesByKey.has(key)) packagesByKey.set(key, pkg);
	}
	const packages = [...packagesByKey.values()];
	const latest = (p: InstalledPackageInfo) => {
		const name = updatableNpmPackageName(p.source);
		const version = name ? updates[name]?.latest : undefined;
		return p.status === "installed" &&
			p.kind === "package" &&
			p.declarations.length === 1 &&
			version &&
			p.installedVersion &&
			isNewerVersion(version, p.installedVersion)
			? version
			: undefined;
	};
	const key = (p: InstalledPackageInfo) => packageUpdateKey(p);
	const blocked = (p: InstalledPackageInfo) =>
		Boolean(
			!inventory ||
				inventoryLoading ||
				inventoryError ||
				(p.scope === "user" ? inventory.userError : !inventory.project || inventory.project.error) ||
				removing[key(p)] ||
				isPackageUpdatePending(states[key(p)]) ||
				states[key(p)]?.status === "unknown",
		);
	const pathWithin = (path: string, root?: string) => {
		if (!root) return false;
		const base = root.replace(/[\\/]+$/, "");
		return path === base || path.startsWith(`${base}/`) || path.startsWith(`${base}\\`);
	};
	const matchesProject = (p: InstalledPackageInfo) =>
		p.scope === "user" ||
		(!!snapshot &&
			!!inventory?.project?.path &&
			environmentEntityRef(snapshot.cwd).id === environmentEntityRef(inventory.project.path).id);
	const loaded = (p: InstalledPackageInfo) =>
		snapshot && matchesProject(p)
			? snapshot.resources.extensions.filter(
					(e) =>
						e.scope === p.scope &&
						(p.declarations.includes(e.source) ||
							e.source === p.source ||
							(p.kind === "local" && (e.source === "auto" || e.source === "local"))) &&
						pathWithin(e.path, p.installedPath),
				)
			: [];
	const errors = (p: InstalledPackageInfo) =>
		snapshot && matchesProject(p) && p.installedPath
			? snapshot.resources.extensionErrors.filter(
					(e) =>
						e.level === "error" &&
						pathWithin(e.path, p.installedPath) &&
						packages.filter((candidate) => pathWithin(e.path, candidate.installedPath)).length === 1,
				)
			: [];
	const filtered = packages.filter((p) => {
		const state = states[key(p)];
		const attention =
			p.status !== "installed" ||
			errors(p).length > 0 ||
			!!removeErrors[key(p)] ||
			state?.status === "unknown" ||
			state?.status === "not-run" ||
			(state?.status === "finished" && state.result.status === "failed");
		const matches = `${p.name} ${p.description} ${p.source} ${p.installedVersion ?? ""}`
			.toLowerCase()
			.includes(query.toLowerCase());
		return (
			matches &&
			(scope === "all" || p.scope === scope) &&
			(filter === "all" || (filter === "updates" ? !!latest(p) || retained.includes(key(p)) : attention))
		);
	});
	const targets = filtered.flatMap((p) => {
		const version = latest(p);
		return version && !blocked(p) ? [{ package: p, targetVersion: version }] : [];
	});
	const active =
		detail?.kind === "installed"
			? (packages.find((p) => p.id === detail.pkg.id && p.scope === detail.pkg.scope) ?? detail.pkg)
			: null;
	const activeState = active ? states[key(active)] : undefined;
	const builtinDescription = (p: BuiltinCapabilityInfo) => {
		switch (p.id) {
			case "codemode":
				return t("settings.extensions.card.builtinCodemode");
			case "tool-search":
				return t("settings.extensions.card.builtinToolSearch");
			case "mcp":
				return t("settings.extensions.card.builtinMcp");
			case "llama.cpp":
				return t("settings.extensions.card.builtinLlama");
			default:
				return p.description;
		}
	};
	const typeLabels = (types: string[]) =>
		types
			.map((type) => {
				switch (type) {
					case "extension":
					case "skill":
					case "prompt":
					case "theme":
						return t(`settings.extensions.type.${type}`);
					default:
						return type;
				}
			})
			.join(", ");
	const builtinOwner = t(
		environment.kind === "local"
			? "settings.extensions.card.builtinAppOwner"
			: "settings.extensions.card.builtinRemoteOwner",
	);
	const select = "rounded-lg bg-hover px-2 py-2 text-ui-12 text-ink-dim";
	const input = "w-[320px] max-w-full rounded-lg bg-hover px-3 py-2 text-ui-13 outline-none";
	return (
		<div>
			<div role="tablist" className="mt-3 flex rounded-lg bg-hover p-0.5">
				{(["browse", "loaded", "builtin"] as const).map((id) => (
					<button
						role="tab"
						aria-selected={tab === id}
						type="button"
						key={id}
						className={`flex-1 rounded-md px-3 py-1 text-ui-12 ${tab === id ? "bg-surface font-medium text-ink shadow-sm" : "text-ink-dim"}`}
						onClick={() => {
							setTab(id);
							setDetail(null);
							setRetained([]);
							setFilter("all");
						}}
					>
						{t(`settings.extensions.tab.${id}`)}
					</button>
				))}
			</div>
			<div className="sticky top-0 z-10 flex flex-wrap items-center gap-2 bg-surface py-3">
				<input
					aria-label={t("settings.extensions.searchPlaceholder")}
					className={input}
					placeholder={t("settings.extensions.searchPlaceholder")}
					value={tab === "browse" ? catalogQuery : query}
					onChange={(e) => {
						if (tab === "browse") setCatalogQuery(e.target.value);
						else {
							setQuery(e.target.value);
							setRetained([]);
						}
					}}
				/>
				{tab === "browse" ? (
					<select
						aria-label={t("settings.extensions.card.type")}
						className={select}
						value={catalogType}
						onChange={(e) => setCatalogType(e.target.value as typeof catalogType)}
					>
						{(["", "extension", "skill", "prompt", "theme"] as const).map((id) => (
							<option key={id} value={id}>
								{t(`settings.extensions.type.${id || "all"}`)}
							</option>
						))}
					</select>
				) : (
					<select
						aria-label={t("settings.extensions.card.filter")}
						className={select}
						value={filter}
						onChange={(e) => changeFilter(e.target.value)}
					>
						{(tab === "loaded"
							? (["all", "updates", "attention"] as const)
							: (["all", "available", "unavailable"] as const)
						).map((id) => (
							<option key={id} value={id}>
								{t(`settings.extensions.card.${id}`)}
							</option>
						))}
					</select>
				)}
				{tab === "loaded" && (
					<>
						<select
							aria-label={t("settings.extensions.card.project")}
							className={select}
							value={project ?? ""}
							onChange={(e) => {
								const path = e.target.value || null;
								trustAttempt.current++;
								setProject(path);
								if (path) void checkProjectTrust(path);
								setRetained([]);
								setDetail(null);
							}}
						>
							<option value="">{t("settings.extensions.card.userOnly")}</option>
							{project && !projects.some((p) => p.cwd === project) && (
								<option value={project}>{environmentEntityRef(project).id}</option>
							)}
							{projects.map((p) => (
								<option key={p.cwd} value={p.cwd}>
									{p.name} — {environmentEntityRef(p.cwd).id}
								</option>
							))}
						</select>
						<select
							aria-label={t("settings.extensions.card.scope")}
							className={select}
							value={scope}
							onChange={(e) => {
								setScope(e.target.value);
								setRetained([]);
							}}
						>
							<option value="all">{t("settings.extensions.card.allScopes")}</option>
							<option value="user">{t("settings.extensions.scopeUser")}</option>
							<option value="project">{t("settings.extensions.scopeProject")}</option>
						</select>
						<button
							type="button"
							className={`${action} ml-auto`}
							disabled={!targets.length || batch}
							onClick={() => {
								setRetained(targets.map((x) => key(x.package)));
								void updateMany(targets);
							}}
						>
							{t("settings.extensions.updateList", { count: targets.length })}
						</button>
					</>
				)}
			</div>
			{(inventoryError || inventory?.userError || inventory?.project?.error) && tab !== "builtin" && (
				<div role="alert" className="mb-3 text-ui-12 text-ink-dim">
					{inventoryError && inventory ? `${t("settings.extensions.card.stale")} · ` : ""}
					{[inventoryError ?? undefined, inventory?.userError, inventory?.project?.error]
						.filter(Boolean)
						.map(errorMessage)
						.join(" · ")}{" "}
					<button type="button" className={action} onClick={() => void refreshInventory()}>
						{t("settings.extensions.retry")}
					</button>
					{project && inventory?.project?.error && (
						<button type="button" className={action} onClick={() => void checkProjectTrust(project)}>
							{t("settings.extensions.card.checkTrust")}
						</button>
					)}
				</div>
			)}
			{tab === "loaded" && (
				<>
					{snapshot?.resources.extensionErrors.some((e) => !packages.some((p) => errors(p).includes(e))) && (
						<details className="mb-3 text-ui-12 text-ink-dim">
							<summary>
								{t("settings.extensions.card.sessionDiagnostics")} —{" "}
								{environment.kind === "local"
									? t("settings.extensions.card.local")
									: `${environment.connectionId} · ${environment.environmentId}`}{" "}
								· {environmentEntityRef(snapshot.id).id} · {environmentEntityRef(snapshot.cwd).id}
							</summary>
							{snapshot.resources.extensionErrors
								.filter((e) => !packages.some((p) => errors(p).includes(e)))
								.map((e) => (
									<p key={`${e.path}:${e.error}`} className="break-all">
										{e.level === "info"
											? t("settings.extensions.card.runtimeInfo")
											: t("settings.extensions.card.loadError")}
										: {e.path} — {e.error}
									</p>
								))}
						</details>
					)}
					{inventoryLoading && (
						<p className="text-ui-12 text-ink-faint">{t("settings.extensions.loading")}</p>
					)}
					<ul className={grid}>
						{filtered.map((p) => {
							const version = latest(p);
							const state = states[key(p)];
							return (
								<li key={`${p.scope}:${p.id}`} className={card}>
									<button
										type="button"
										className="min-w-0 text-left"
										onClick={() => open({ kind: "installed", pkg: p })}
									>
										<span className="block truncate text-ui-13 font-medium text-ink">{p.name}</span>
										<span className="mt-1 block truncate text-ui-11 text-ink-faint">
											{typeLabels(p.types) ||
												t(
													p.kind === "local"
														? "settings.extensions.card.localSource"
														: "settings.extensions.card.packageSource",
												)}
										</span>
										<span className="mt-3 line-clamp-2 min-h-10 text-ui-12 text-ink-dim">
											{p.description || p.source}
										</span>
									</button>
									<p className="mt-auto truncate text-ui-11 text-ink-faint">
										{t(
											p.scope === "user"
												? "settings.extensions.scopeUser"
												: "settings.extensions.scopeProject",
										)}{" "}
										{p.scope === "project" && project ? environmentEntityRef(project).id : ""}{" "}
										{p.installedVersion ?? ""}
									</p>
									<div className="mt-2 flex min-w-0 items-center justify-between gap-1">
										<span className="truncate text-ui-11 text-ink-faint">
											{removing[key(p)]
												? t("settings.extensions.removing")
												: state
													? state.status === "finished"
														? t(`settings.extensions.card.result.${state.result.status}`)
														: t(`settings.extensions.card.state.${state.status}`)
													: removeErrors[key(p)]
														? t("settings.extensions.card.operationFailed")
														: p.status === "installed"
															? t(
																	errors(p).length
																		? "settings.extensions.card.loadError"
																		: "settings.extensions.installed",
																)
															: t("settings.extensions.card.attention")}
											{state && errors(p).length > 0 && ` · ${t("settings.extensions.card.loadError")}`}
										</span>
										{version && (
											<button
												type="button"
												className={action}
												disabled={blocked(p) || batch}
												onClick={() => void updateOne(p, version)}
											>
												{t("settings.extensions.update")}
											</button>
										)}
									</div>
								</li>
							);
						})}
					</ul>
					{!inventoryLoading && inventory && !filtered.length && (
						<p className="py-8 text-ui-13 text-ink-faint">{t("settings.extensions.noResults")}</p>
					)}
				</>
			)}
			{tab === "builtin" && (
				<>
					{builtinsLoading && <p>{t("settings.extensions.loading")}</p>}
					{builtinsError && (
						<div role="alert">
							{errorMessage(builtinsError)}{" "}
							<button type="button" className={action} onClick={() => void refreshBuiltins()}>
								{t("settings.extensions.retry")}
							</button>
						</div>
					)}
					<ul className={grid}>
						{builtins
							?.filter(
								(p) =>
									`${p.name} ${p.description}`.toLowerCase().includes(query.toLowerCase()) &&
									(filter === "all" || (filter === "available") === p.available),
							)
							.map((p) => (
								<li className={card} key={p.id}>
									<button
										type="button"
										className="flex h-full min-w-0 flex-col text-left"
										onClick={() => open({ kind: "builtin", pkg: p })}
									>
										<span className="block w-full truncate text-ui-13 font-medium">{p.name}</span>
										<span className="mt-3 line-clamp-2 text-ui-12 text-ink-dim">{builtinDescription(p)}</span>
										<span className="mt-auto text-ui-11 text-ink-faint">
											{builtinOwner} ·{" "}
											{t(
												p.available
													? "settings.extensions.card.available"
													: "settings.extensions.card.unavailable",
											)}
										</span>
									</button>
								</li>
							))}
					</ul>
				</>
			)}
			{tab === "browse" && (
				<>
					{catalogLoading && <p>{t("settings.extensions.loading")}</p>}
					{catalogError && (
						<div role="alert">
							{errorMessage(catalogError)}{" "}
							<button type="button" className={action} onClick={() => void searchCatalog(false)}>
								{t("settings.extensions.retry")}
							</button>
						</div>
					)}
					<ul className={grid}>
						{catalog.map((p) => {
							const matches = packages.filter((x) => npmSourceToPackageName(x.source) === p.name);
							const unknown =
								!inventory ||
								!!inventoryError ||
								!!inventory.userError ||
								!!inventory.project?.error ||
								inventoryLoading ||
								!!installUnknown[p.name];
							return (
								<li key={p.name} className={card}>
									<button
										type="button"
										className="min-w-0 text-left"
										onClick={() => open({ kind: "catalog", pkg: p })}
									>
										<span className="block truncate text-ui-13 font-medium">{p.name}</span>
										<span className="mt-1 block truncate text-ui-11 text-ink-faint">
											{typeLabels(p.types)}
										</span>
										<span className="mt-3 line-clamp-2 min-h-10 text-ui-12 text-ink-dim">
											{p.description}
										</span>
									</button>
									<p className="mt-auto truncate text-ui-11 text-ink-faint">
										{p.author} · {t("settings.extensions.downloadsPerMonth", { count: p.downloads })}
									</p>
									<div className="mt-2 flex items-center justify-between">
										<span className="text-ui-11 text-ink-faint">
											{matches.length
												? t("settings.extensions.installed")
												: unknown
													? t("settings.extensions.card.unknown")
													: installErrors[p.name]
														? t("settings.extensions.card.operationFailed")
														: ""}
										</span>
										<button
											type="button"
											className={action}
											disabled={
												!matches.length && !installUnknown[p.name] && (unknown || !!installing[p.name])
											}
											onClick={() => {
												if (installUnknown[p.name]) void reconcileInstall(p.name);
												else if (matches.length === 1 && matches[0])
													open({ kind: "installed", pkg: matches[0] });
												else if (matches.length || isSubagentPackage(p)) open({ kind: "catalog", pkg: p });
												else void install(p.name);
											}}
										>
											{installUnknown[p.name]
												? t("settings.extensions.card.checkResult")
												: matches.length
													? t("settings.extensions.card.manage")
													: t(
															installing[p.name]
																? "settings.extensions.installing"
																: "settings.extensions.install",
														)}
										</button>
									</div>
								</li>
							);
						})}
					</ul>
					{total > catalog.length && (
						<button
							type="button"
							className={`${action} mt-3`}
							disabled={catalogLoadingMore}
							onClick={() => void searchCatalog(true)}
						>
							{t("settings.extensions.loadMore", { count: total - catalog.length })}
						</button>
					)}
				</>
			)}
			{detail && (
				<DetailDrawer
					name={detail.pkg.name}
					onClose={() => setDetail(null)}
					returnFocus={previousFocus.current}
				>
					<p className="mt-4 whitespace-pre-wrap break-words text-ui-13 text-ink-dim">
						{detail.kind === "builtin" ? builtinDescription(detail.pkg) : detail.pkg.description}
					</p>
					{detail.kind === "builtin" && (
						<p className="mt-4 text-ui-12 text-ink-dim">
							{builtinOwner} ·{" "}
							{t(
								detail.pkg.available
									? "settings.extensions.card.available"
									: "settings.extensions.card.unavailable",
							)}{" "}
							{detail.pkg.id === "llama.cpp" && detail.pkg.reason
								? t("settings.extensions.card.builtinLlamaReason")
								: detail.pkg.reason}
						</p>
					)}
					{detail.kind === "catalog" && (
						<>
							<p className="mt-4 text-ui-12 text-ink-dim">
								{detail.pkg.author} · {typeLabels(detail.pkg.types)}
							</p>
							{installErrors[detail.pkg.name] && (
								<p role="alert">{errorMessage(installErrors[detail.pkg.name])}</p>
							)}
							{packages
								.filter((p) => npmSourceToPackageName(p.source) === detail.pkg.name)
								.map((p) => (
									<button
										type="button"
										className={`${action} mt-3 block`}
										key={`${p.scope}:${p.id}`}
										onClick={() => setDetail({ kind: "installed", pkg: p })}
									>
										{t(
											p.scope === "user"
												? "settings.extensions.scopeUser"
												: "settings.extensions.scopeProject",
										)}{" "}
										{p.scope === "project" ? project : ""} {p.installedVersion}
									</button>
								))}
							{!packages.some((p) => npmSourceToPackageName(p.source) === detail.pkg.name) && (
								<>
									{isSubagentPackage(detail.pkg) && (
										<p className="mt-3 text-ui-12 text-ink-dim">
											{t("settings.extensions.subagentInstallWarning")}
										</p>
									)}
									<button
										type="button"
										className={`${action} mt-3`}
										disabled={
											!inventory ||
											!!inventoryError ||
											!!inventory.userError ||
											!!inventory.project?.error ||
											inventoryLoading ||
											!!installUnknown[detail.pkg.name] ||
											!!installing[detail.pkg.name]
										}
										onClick={() => {
											if (isSubagentPackage(detail.pkg) && !warning) setWarning(true);
											else void install(detail.pkg.name);
										}}
									>
										{t(
											warning ? "settings.extensions.subagentInstallConfirm" : "settings.extensions.install",
										)}
									</button>
								</>
							)}
						</>
					)}
					{active && (
						<>
							<dl className="mt-4 space-y-2 break-all text-ui-12 text-ink-dim">
								<div>
									<dt>{t("settings.extensions.card.type")}</dt>
									<dd>
										{typeLabels(active.types) ||
											t(
												active.kind === "local"
													? "settings.extensions.card.localSource"
													: "settings.extensions.card.packageSource",
											)}
									</dd>
								</div>
								<div>
									<dt>{t("settings.extensions.card.source")}</dt>
									<dd>{active.source}</dd>
								</div>
								<div>
									<dt>{t("settings.extensions.card.environment")}</dt>
									<dd>
										{t(
											environment.kind === "local"
												? "settings.extensions.card.local"
												: "settings.extensions.card.remote",
										)}
									</dd>
								</div>
								<div>
									<dt>{t("settings.extensions.card.scope")}</dt>
									<dd>
										{t(
											active.scope === "user"
												? "settings.extensions.scopeUser"
												: "settings.extensions.scopeProject",
										)}{" "}
										{active.scope === "project" && project ? environmentEntityRef(project).id : ""}
									</dd>
								</div>
								<div>
									<dt>{t("settings.extensions.card.version")}</dt>
									<dd>{active.installedVersion ?? t("settings.extensions.card.unknown")}</dd>
								</div>
								{active.installedPath && (
									<div>
										<dt>{t("settings.extensions.card.path")}</dt>
										<dd>{active.installedPath}</dd>
									</div>
								)}
								<div>
									<dt>{t("settings.extensions.card.declarations")}</dt>
									<dd>{active.declarations.join(", ")}</dd>
								</div>
								{active.projectOverrides?.length ? (
									<div>
										<dt>
											{t("settings.extensions.card.projectOverrides")} ·{" "}
											{inventory?.project?.path ? environmentEntityRef(inventory.project.path).id : ""}
										</dt>
										<dd className="whitespace-pre-wrap">{active.projectOverrides.join("\n")}</dd>
									</div>
								) : null}
								{active.error && <dd>{active.error}</dd>}
								{removeErrors[key(active)] && <dd>{errorMessage(removeErrors[key(active)])}</dd>}
								{activeState?.status === "unknown" && <dd>{errorMessage(activeState.error)}</dd>}
								{activeState?.status === "finished" && activeState.result.status === "failed" && (
									<dd>{errorMessage(activeState.result.error)}</dd>
								)}
								{activeState?.status === "finished" &&
								activeState.result.status !== "failed" &&
								activeState.result.reload?.busy ? (
									<dd>
										{t("settings.extensions.updateReloadBusy", { count: activeState.result.reload.busy })}
									</dd>
								) : null}
								{activeState?.status === "finished" &&
								activeState.result.status !== "failed" &&
								activeState.result.reload?.failed ? (
									<dd>
										{t("settings.extensions.updateReloadFailed", {
											count: activeState.result.reload.failed,
										})}
									</dd>
								) : null}
							</dl>
							{activeState?.status === "unknown" &&
								(activeState.operation === "remove" || activeState.targetVersion) && (
									<button
										type="button"
										className={action}
										onClick={() => {
											if (activeState.operation === "remove") void reconcileRemoval(active);
											else if (activeState.targetVersion) void updateOne(active, activeState.targetVersion);
										}}
									>
										{t("settings.extensions.card.checkResult")}
									</button>
								)}
							{latest(active) && (
								<p className="mt-4 text-ui-12 text-ink-faint">{t("settings.extensions.updateRisk")}</p>
							)}
							{snapshot && (loaded(active).length > 0 || errors(active).length > 0) ? (
								<section className="mt-4 space-y-2 break-all text-ui-12 text-ink-dim">
									<h3>
										{t("settings.extensions.card.sessionReference")} — {environmentEntityRef(snapshot.id).id}{" "}
										· {environmentEntityRef(snapshot.cwd).id}
									</h3>
									{loaded(active).length === 0 && <p>{t("settings.extensions.card.runtimeUnknown")}</p>}
									{loaded(active).map((e) => (
										<p key={e.path}>
											{e.name} · {e.path}
											<br />
											{t("settings.extensions.card.tools")}: {e.tools.join(", ")} ({e.toolsCount})<br />
											{t("settings.extensions.card.commands")}: {e.commands.join(", ")}
											<br />
											{t("settings.extensions.card.flags")}: {e.flagsCount} ·{" "}
											{t("settings.extensions.card.shortcuts")}: {e.shortcutsCount}
										</p>
									))}
									{errors(active).map((e) => (
										<p key={`${e.path}:${e.error}`} role="alert">
											{t("settings.extensions.card.loadError")}: {e.path} — {e.error}
										</p>
									))}
								</section>
							) : (
								<p className="mt-4 text-ui-12 text-ink-faint">
									{t("settings.extensions.card.runtimeUnknown")}
								</p>
							)}
							{active.kind === "package" &&
								active.status !== "conflict" &&
								active.declarations.length === 1 && (
									<div className="mt-4">
										<button
											type="button"
											className={action}
											disabled={blocked(active)}
											onClick={() => setConfirm(true)}
										>
											{t("settings.extensions.uninstall")}
										</button>
										{confirm && (
											<div className="mt-2 text-ui-12 text-ink-dim">
												<p>
													{t("settings.extensions.card.confirmRemove")} {active.name} —{" "}
													{t(
														active.scope === "user"
															? "settings.extensions.scopeUser"
															: "settings.extensions.scopeProject",
													)}{" "}
													{active.scope === "project" && project ? environmentEntityRef(project).id : ""}
												</p>
												<button
													type="button"
													className={action}
													disabled={blocked(active)}
													onClick={() => {
														void remove(active);
														setConfirm(false);
													}}
												>
													{t("settings.extensions.confirmUninstall")}
												</button>
											</div>
										)}
									</div>
								)}
						</>
					)}
				</DetailDrawer>
			)}
		</div>
	);
}

import {
	type ConfiguredPackageInfo,
	configuredPackageKey,
	isNewerVersion,
	npmSourceToPackageName,
	updatableNpmPackageName,
} from "@percho/shared";
import { useMemo } from "react";
import { useT } from "../../../i18n";
import {
	isPackageUpdatePending,
	type PackageUpdateTarget,
	packageProjectContext,
	packageUpdateKey,
} from "../../../lib/package-updates";
import { useCatalogStore } from "../../../stores/catalog";
import { useSessionsStore } from "../../../stores/sessions";
import { useSettingsStore } from "../../../stores/settings";
import { ExtensionRow } from "./rows";

/** 已加载：当前项目（活跃会话）加载的扩展及其注册的工具/命令 */
export function LoadedSection({ sessionId = null }: { sessionId?: string | null }) {
	const t = useT();
	const projectContext = useSessionsStore((s) => packageProjectContext(sessionId, s.sessions));
	const extensions = useSettingsStore((s) => s.extensions);
	const diagnostics = useSettingsStore((s) => s.extensionErrors);
	// 1.0.4：诊断分两档 —— info（不阻塞的说明，如未接的官方内置扩展）走灰字，error 才走红块
	const errors = diagnostics.filter((d) => d.level !== "info");
	const notices = diagnostics.filter((d) => d.level === "info");
	const configuredPackages = useCatalogStore((s) =>
		s.configuredSessionId === sessionId ? s.configuredPackages : null,
	);
	const packageUpdates = useCatalogStore((s) => s.packageUpdates);
	const packageUpdateStates = useCatalogStore((s) => s.packageUpdateStates);
	const removingSources = useCatalogStore((s) => s.removingSources);
	const updatingBatch = useCatalogStore((s) => s.updatingBatch);
	const updatePackages = useCatalogStore((s) => s.updatePackages);

	// 已加载扩展的 source 命中已配置包 → 可卸载（source 为 npm:/git: 等安装源时）
	const configuredBySource = useMemo(() => {
		const map = new Map<string, ConfiguredPackageInfo>();
		for (const p of configuredPackages ?? []) {
			map.set(configuredPackageKey(p), p);
		}
		return map;
	}, [configuredPackages]);

	const targets = new Map<string, PackageUpdateTarget>();
	for (const extension of extensions ?? []) {
		const configured = configuredBySource.get(configuredPackageKey(extension));
		if (!configured?.installedVersion) continue;
		const name = updatableNpmPackageName(configured.source);
		const latest = name ? packageUpdates[name]?.latest : undefined;
		if (latest && isNewerVersion(latest, configured.installedVersion)) {
			targets.set(packageUpdateKey(configured, projectContext), {
				source: configured.source,
				scope: configured.scope,
				targetVersion: latest,
			});
		}
	}
	const availableTargets = [...targets.entries()].filter(
		([key]) => !isPackageUpdatePending(packageUpdateStates[key]) && !removingSources[key],
	);
	const displayCount = updatingBatch ? targets.size : availableTargets.length;

	if (extensions === null) {
		return (
			<p className="py-8 text-center text-ui-13 text-ink-faint">{t("settings.extensions.emptyNoSession")}</p>
		);
	}
	return (
		<div>
			<p className="mb-2 text-ui-11 text-ink-faint">{t("settings.extensions.updateRisk")}</p>
			{displayCount > 0 && (
				<button
					type="button"
					className="rounded-lg px-2 py-1 text-ui-12 font-medium text-ink-faint hover:bg-hover disabled:opacity-40"
					disabled={updatingBatch}
					onClick={() => void updatePackages(availableTargets.map(([, target]) => target))}
				>
					{t("settings.extensions.updateList", { count: displayCount })}
				</button>
			)}
			{extensions.length === 0 && diagnostics.length === 0 ? (
				<p className="py-8 text-center text-ui-13 text-ink-faint">{t("settings.extensions.empty")}</p>
			) : (
				<ul className="divide-y divide-border">
					{extensions.map((extension) => (
						<ExtensionRow
							key={extension.path}
							extension={extension}
							sessionId={sessionId}
							configured={configuredBySource.get(configuredPackageKey(extension)) ?? null}
							latestVersion={packageUpdates[npmSourceToPackageName(extension.source) ?? ""]?.latest}
						/>
					))}
				</ul>
			)}
			{notices.length > 0 && (
				<ul className="mt-4 space-y-1">
					{notices.map((notice) => (
						<li key={notice.path} className="text-ui-11 leading-relaxed text-ink-faint">
							<span className="font-mono">{notice.path}</span> — {t("settings.extensions.unavailableBuiltin")}
						</li>
					))}
				</ul>
			)}
			{errors.length > 0 && (
				<div className="mt-4 rounded-lg bg-red-50 px-3 py-2">
					<p className="text-ui-11 font-medium text-red-600">
						{t("settings.extensions.loadErrors", { count: errors.length })}
					</p>
					<ul className="mt-1 space-y-1">
						{errors.map((err) => (
							<li key={err.path} className="text-ui-11 leading-relaxed text-red-500">
								<span className="font-mono">{err.path}</span> — {err.error}
							</li>
						))}
					</ul>
				</div>
			)}
		</div>
	);
}

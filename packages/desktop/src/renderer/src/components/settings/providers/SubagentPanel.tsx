import { isSubagentPackage, THINKING_LEVELS } from "@percho/shared";
import { useEffect, useState } from "react";
import { getExecutionApi } from "../../../environment-api";
import { useEnvironment } from "../../../environment-context";
import { type MessageKey, useT } from "../../../i18n";
import { modelsInDisplayOrder } from "../../../lib/model-display-order";
import { selectEnvironmentModels, useSessionsStore } from "../../../stores/sessions";
import { useSettingsStore } from "../../../stores/settings";
import { Select } from "../../ui/Select";
import { SettingsSwitchRow } from "../SettingsSwitchRow";
import { WebSearchCard } from "../WebSearchCard";

/** 已配置包中疑似提供 subagent 能力的（npm: 前缀剥掉后按启发式判定，spec D5）。 */
function subagentPackageNames(packages: { source: string }[] | null): string[] {
	return [
		...new Set(
			(packages ?? [])
				.map((pkg) => pkg.source.replace(/^npm:/, ""))
				.filter((name) => isSubagentPackage({ name, description: "" })),
		),
	];
}

/** 模型 → 子代理与工具：子代理执行器开关与逐个子代理的模型覆盖，外加联网搜索凭据。 */
export function SubagentPanel() {
	const t = useT();
	const loading = useSettingsStore((s) => s.loading);
	const subagents = useSettingsStore((s) => s.subagents);
	const prefs = useSettingsStore((s) => s.modelPrefs);
	const setSubagentModel = useSettingsStore((s) => s.setSubagentModel);
	const setSubagentThinking = useSettingsStore((s) => s.setSubagentThinking);
	const setSubagentPreferBuiltin = useSettingsStore((s) => s.setSubagentPreferBuiltin);
	const environment = useEnvironment();
	const models = useSessionsStore((state) => selectEnvironmentModels(state, environment));
	const displayModels = modelsInDisplayOrder(models, prefs?.modelDisplayOrder, prefs?.providerDisplayOrder);
	const [conflicts, setConflicts] = useState<string[]>([]);

	// 这里只生成用户级提示，不更改扩展页独立的项目选择或清单。
	useEffect(() => {
		let cancelled = false;
		void getExecutionApi(environment)
			.getPackageInventory({})
			.then(
				(result) => {
					if (!cancelled && !result.userError)
						setConflicts(subagentPackageNames(result.packages.filter((pkg) => pkg.scope === "user")));
				},
				() => {},
			);
		return () => {
			cancelled = true;
		};
	}, [environment]);

	if (loading && prefs === null) {
		return <p className="py-8 text-center text-ui-13 text-ink-faint">{t("settings.loading")}</p>;
	}

	const preferBuiltin = prefs?.subagentPreferBuiltin !== false;
	const thinkingLabel = (level: string) => t(`thinkingLevels.${level}` as MessageKey);

	return (
		<div className="flex flex-col gap-4">
			<div>
				<h3 className="mb-2 text-ui-15 font-medium text-ink">{t("settings.models.subagentCardTitle")}</h3>
				<section className="w-full rounded-xl border border-border bg-surface p-4">
					<SettingsSwitchRow
						title={t("settings.models.subagentExecutorTitle")}
						hint={t("settings.models.subagentExecutorHint")}
						checked={preferBuiltin}
						disabled={prefs === null}
						onCheckedChange={(enabled) => void setSubagentPreferBuiltin(enabled)}
					/>
					{preferBuiltin && conflicts.length > 0 && (
						<p className="mt-0.5 text-ui-11 leading-relaxed text-ink-faint">
							{t("settings.models.subagentExecutorConflictHint", { names: conflicts.join(", ") })}
						</p>
					)}
					{subagents.length === 0 ? (
						<p className="py-4 text-center text-ui-13 text-ink-faint">
							{t("settings.models.subagentsEmpty")}
						</p>
					) : (
						<ul className="mt-1 divide-y divide-border">
							{subagents.map((agent) => {
								const selected = prefs?.subagentModels[agent.name] ?? "";
								const hasSelectedModel = models.some((model) => `${model.provider}/${model.id}` === selected);
								const thinking = prefs?.subagentThinking?.[agent.name] ?? "";
								return (
									<li key={agent.name} className="py-3">
										<div className="mb-1.5">
											<p className="text-ui-13 font-medium text-ink">{agent.name}</p>
											{agent.description && <p className="text-ui-11 text-ink-faint">{agent.description}</p>}
										</div>
										<div className="grid max-w-[460px] grid-cols-[minmax(0,1fr)_150px] gap-2">
											<Select
												value={selected}
												options={[
													{ value: "", label: t("settings.models.inherit") },
													...(selected && !hasSelectedModel ? [{ value: selected, label: selected }] : []),
													...displayModels.map((model) => ({
														value: `${model.provider}/${model.id}`,
														label: `${model.providerName} · ${model.label}`,
													})),
												]}
												onChange={(value) => void setSubagentModel(agent.name, value || null)}
											/>
											<Select
												value={thinking}
												options={[
													{
														value: "",
														label: agent.thinking
															? t("settings.models.subagentThinkingInheritWith", {
																	level: thinkingLabel(agent.thinking),
																})
															: t("settings.models.subagentThinkingInherit"),
													},
													...THINKING_LEVELS.map((level) => ({ value: level, label: thinkingLabel(level) })),
												]}
												onChange={(value) => void setSubagentThinking(agent.name, value || null)}
											/>
										</div>
										{agent.denyWarnings?.length ? (
											<p className="mt-1 text-ui-11 text-ink-faint">
												{t("settings.models.subagentDenyInvalid", { value: agent.denyWarnings.join(", ") })}
											</p>
										) : null}
										{agent.thinkingWarning && (
											<p className="mt-1 text-ui-11 text-ink-faint">
												{t("settings.models.subagentThinkingInvalid", { value: agent.thinkingWarning })}
											</p>
										)}
									</li>
								);
							})}
						</ul>
					)}
				</section>
			</div>
			<WebSearchCard />
		</div>
	);
}

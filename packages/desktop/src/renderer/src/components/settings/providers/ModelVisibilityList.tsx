import { isModelVisible, type ModelPrefs, type ProviderInfo } from "@percho/shared";
import { useState } from "react";
import { useT } from "../../../i18n";
import { inModelDisplayOrder, providerDisplayOrder } from "../../../lib/model-display-order";
import { useSettingsStore } from "../../../stores/settings";
import { SearchIcon } from "../../icons";
import { Switch } from "../../ui/Switch";

const EMPTY_MODEL_PREFS: ModelPrefs = { hiddenModels: {}, subagentModels: {} };

/** 搜索归一：忽略大小写与空格/连字符/标点差异（"gpt6" 能匹配 "GPT-6 Astra"） */
function normalizeSearch(value: string): string {
	return value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

function matchesQuery(model: ProviderInfo["models"][number], query: string): boolean {
	const needle = normalizeSearch(query);
	if (!needle) return true;
	return normalizeSearch(model.name).includes(needle) || normalizeSearch(model.id).includes(needle);
}

/** 弹窗内的模型可见性切换：列表定高滚动，模型再多也不挤占其他编辑项；中转站模型多时可搜索 */
export function ModelVisibilityList({ provider }: { provider: ProviderInfo }) {
	const t = useT();
	const modelPrefs = useSettingsStore((s) => s.modelPrefs) ?? EMPTY_MODEL_PREFS;
	const setModelHidden = useSettingsStore((s) => s.setModelHidden);
	const [search, setSearch] = useState("");

	if (provider.models.length === 0) return null;
	const query = search.trim();
	const ordered = inModelDisplayOrder(
		provider.models,
		providerDisplayOrder(modelPrefs.modelDisplayOrder, provider.id),
		(model) => model.id,
	);
	const models = query ? ordered.filter((model) => matchesQuery(model, query)) : ordered;

	return (
		<div className="mt-4 border-t border-border pt-3">
			<div className="mb-2 flex items-center justify-between gap-2">
				<p className="text-ui-11 font-medium text-ink-dim">{t("settings.providers.modelVisibility")}</p>
				{query ? (
					<span className="shrink-0 text-ui-11 text-ink-faint">
						{t("settings.providers.searchModelsCount", {
							count: models.length,
							total: provider.models.length,
						})}
					</span>
				) : null}
			</div>
			<div className="relative mb-2">
				<SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-ink-faint" />
				<input
					type="text"
					aria-label={t("settings.providers.searchModels")}
					placeholder={t("settings.providers.searchModels")}
					value={search}
					onChange={(event) => setSearch(event.target.value)}
					className="w-full rounded-lg border border-border bg-surface py-2 pr-3 pl-8 text-ui-12 text-ink outline-none focus:border-ink-faint"
				/>
			</div>
			{models.length === 0 ? (
				<p className="rounded-lg bg-hover/60 px-3 py-5 text-center text-ui-11 text-ink-faint">
					{t("settings.providers.searchModelsEmpty")}
				</p>
			) : (
				<ul className="thin-scrollbar max-h-56 space-y-0.5 overflow-y-auto overscroll-contain rounded-lg bg-hover/60 py-2 pr-2 pl-3 [scrollbar-gutter:stable]">
					{models.map((model) => {
						const visible = isModelVisible(modelPrefs, provider.id, model.id);
						return (
							<li key={model.id}>
								<div className="flex items-center gap-2 rounded px-1.5 py-1.5 text-ui-11 text-ink-dim hover:bg-surface">
									<span className="min-w-0 flex-1 truncate">{model.name}</span>
									<Switch
										checked={visible}
										aria-label={model.name}
										onCheckedChange={(nextVisible) =>
											void setModelHidden(provider.id, model.id, !nextVisible)
										}
									/>
								</div>
							</li>
						);
					})}
				</ul>
			)}
		</div>
	);
}

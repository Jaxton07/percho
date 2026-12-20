import type { ProviderInfo } from "@percho/shared";
import { useState } from "react";
import { useT } from "../../../i18n";
import { useSettingsStore } from "../../../stores/settings";
import { HintIcon } from "../HintIcon";
import { ModelVisibilityList } from "./ModelVisibilityList";
import { ProviderFormDialog } from "./ProviderFormDialog";

const inputClass =
	"w-full rounded-lg border border-border px-2.5 py-1.5 text-ui-12 outline-none focus:border-ink-faint disabled:cursor-not-allowed disabled:text-ink-faint";

/**
 * 内置 provider 的端点覆写编辑（pi 官方语义）：只填 baseUrl（可选）+ Key。
 * 模型列表永远共享官方配置，不出现在表单里；baseUrl 留空保存 = 清除覆写回官方。
 * 模型可见性切换也收在弹窗里，卡片只保留入口。
 */
export function BuiltinProviderEditForm({
	provider,
	onDone,
}: {
	provider: ProviderInfo;
	onDone: () => void;
}) {
	const t = useT();
	const setProviderBaseUrl = useSettingsStore((s) => s.setProviderBaseUrl);
	const [baseUrl, setBaseUrl] = useState(provider.baseUrl ?? "");
	const [key, setKey] = useState("");
	const [submitting, setSubmitting] = useState(false);

	const save = async () => {
		setSubmitting(true);
		try {
			await setProviderBaseUrl(provider.id, baseUrl, key || undefined);
			onDone();
		} catch {
			// 错误已写入 store.error，表单保持打开
		} finally {
			setSubmitting(false);
		}
	};

	return (
		<div>
			<div className="mt-3">
				<input
					className={inputClass}
					placeholder={t("settings.providers.builtinBaseUrl")}
					value={baseUrl}
					onChange={(e) => setBaseUrl(e.target.value)}
				/>
			</div>
			<div className="mt-3">
				<input
					type="password"
					className={inputClass}
					placeholder={t("settings.providers.customKeyKeep")}
					value={key}
					onChange={(e) => setKey(e.target.value)}
				/>
			</div>
			<ModelVisibilityList provider={provider} />
			<div className="mt-4 flex justify-end gap-2.5 border-t border-border pt-4">
				<button
					type="button"
					className="rounded-lg px-3.5 py-2 text-ui-12 text-ink-dim transition-colors hover:bg-hover"
					onClick={onDone}
				>
					{t("common.cancel")}
				</button>
				<button
					type="button"
					className="rounded-lg bg-ink px-3.5 py-2 text-ui-12 font-medium text-on-ink transition-colors hover:bg-ink-2 disabled:opacity-40"
					onClick={() => void save()}
					disabled={submitting}
				>
					{submitting ? t("settings.providers.submitting") : t("common.save")}
				</button>
			</div>
		</div>
	);
}

/** 内置 provider 编辑弹窗（比自定义 provider 窄） */
export function BuiltinProviderEditDialog({
	provider,
	onDone,
}: {
	provider: ProviderInfo;
	onDone: () => void;
}) {
	const t = useT();
	return (
		<ProviderFormDialog
			title={t("settings.providers.builtinEditTitle", { name: provider.name })}
			titleExtra={<HintIcon label={t("settings.providers.builtinHint", { name: provider.name })} />}
			size="small"
			onClose={onDone}
		>
			<BuiltinProviderEditForm provider={provider} onDone={onDone} />
		</ProviderFormDialog>
	);
}

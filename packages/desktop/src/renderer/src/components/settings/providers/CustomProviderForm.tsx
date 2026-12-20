import {
	type CustomProviderInput,
	KNOWN_APIS,
	type ProviderInfo,
	type UpstreamModelInfo,
} from "@percho/shared";
import { useEffect, useMemo, useState } from "react";
import { useT } from "../../../i18n";
import { useSettingsStore } from "../../../stores/settings";
import { Select } from "../../ui/Select";
import { Tooltip } from "../../ui/Tooltip";
import { ModelRowsEditor } from "./ModelRowsEditor";
import { ModelVisibilityList } from "./ModelVisibilityList";
import { EMPTY_MODEL_ROW, type ModelRow, modelsToRows, rowsToModelInputs, rowsValid } from "./model-rows";
import { ProviderFormDialog } from "./ProviderFormDialog";
import { createUpstreamModelsLoader, EMPTY_UPSTREAM_MODELS_STATE } from "./upstream-models-loader";

const EMPTY_UPSTREAM_MODELS: UpstreamModelInfo[] = [];

interface ProviderFormState {
	id: string;
	name: string;
	baseUrl: string;
	api: string;
	/** 逐模型行（id/上下文/输出/思考/图像），提交时经 rowsToModelInputs 转换 */
	models: ModelRow[];
	apiKey: string;
}

const EMPTY_FORM: ProviderFormState = {
	id: "",
	name: "",
	baseUrl: "",
	api: "openai-completions",
	models: [{ ...EMPTY_MODEL_ROW }],
	apiKey: "",
};

function toInput(form: ProviderFormState): CustomProviderInput {
	return {
		id: form.id,
		name: form.name || undefined,
		baseUrl: form.baseUrl,
		api: form.api,
		models: rowsToModelInputs(form.models),
		apiKey: form.apiKey || undefined,
	};
}

const inputClass =
	"w-full rounded-lg border border-border px-2.5 py-1.5 text-ui-12 outline-none focus:border-ink-faint disabled:cursor-not-allowed disabled:text-ink-faint";

/** 自定义 provider 配置表单内容（添加/编辑共用）：id/baseUrl/api/模型列表/Key。外层标题与边框由弹窗提供 */
function ProviderConfigForm({
	initial,
	lockId,
	visibilityProvider,
	onSubmit,
	onCancel,
}: {
	initial: ProviderFormState;
	/** 编辑模式锁定 ID：它是 models.json/auth.json/会话模型引用的主键，不可改 */
	lockId?: boolean;
	/** 编辑已有 provider 时在弹窗内展示模型可见性切换 */
	visibilityProvider?: ProviderInfo;
	onSubmit: (form: ProviderFormState) => Promise<void>;
	onCancel: () => void;
}) {
	const t = useT();
	const listUpstreamModels = useSettingsStore((s) => s.listUpstreamModels);
	const [form, setForm] = useState(initial);
	const [submitting, setSubmitting] = useState(false);
	const [upstream, setUpstream] = useState(EMPTY_UPSTREAM_MODELS_STATE);
	/** 后端探测补全过的基址（站点根 → .../v1）：非空时取代静态提示 */
	const [normalizedBaseUrl, setNormalizedBaseUrl] = useState<string | null>(null);
	const upstreamLoader = useMemo(
		() => createUpstreamModelsLoader(listUpstreamModels, setUpstream),
		[listUpstreamModels],
	);
	useEffect(() => () => upstreamLoader.dispose(), [upstreamLoader]);

	/** 密钥留空时由所属后端经 SDK 解析已有凭证，失败就地显示。 */
	const fetchUpstream = async () => {
		const result = await upstreamLoader.load({
			providerId: lockId ? form.id : undefined,
			baseUrl: form.baseUrl,
			api: form.api,
			apiKey: form.apiKey,
		});
		if (!result) return;
		// 中转站面板给的「API 地址」常是站点根，后端探测出真实端点后回填，保存的就是这个地址
		if (result.baseUrl === form.baseUrl.trim().replace(/\/+$/, "")) return;
		setForm((f) => ({ ...f, baseUrl: result.baseUrl }));
		setNormalizedBaseUrl(result.baseUrl);
	};

	const update = (field: "id" | "name" | "baseUrl" | "api" | "apiKey", value: string) => {
		if (field !== "name") {
			upstreamLoader.invalidate();
			setNormalizedBaseUrl(null);
		}
		setForm((f) => ({ ...f, [field]: value }));
	};
	const set = (field: "id" | "name" | "baseUrl" | "apiKey") => (e: { target: { value: string } }) =>
		update(field, e.target.value);

	const submit = async () => {
		setSubmitting(true);
		try {
			await onSubmit(form);
		} catch {
			// 错误已写入 store.error，表单保持打开
		} finally {
			setSubmitting(false);
		}
	};

	// models.json 里的 api 理论上必是 KnownApiId；防御性兜底，不在表内也照常显示当前值
	const apiOptions = (KNOWN_APIS as readonly string[]).includes(form.api)
		? KNOWN_APIS
		: [form.api, ...KNOWN_APIS];

	const idInput = (
		<input
			className={inputClass}
			placeholder={t("settings.providers.customId")}
			value={form.id}
			onChange={set("id")}
			disabled={lockId}
		/>
	);

	return (
		<div>
			<div className="grid grid-cols-2 gap-3">
				{lockId ? (
					<Tooltip label={t("settings.providers.customIdLocked")} className="w-full">
						{idInput}
					</Tooltip>
				) : (
					idInput
				)}
				<input
					className={inputClass}
					placeholder={t("settings.providers.customName")}
					value={form.name}
					onChange={set("name")}
				/>
				<input
					className={`${inputClass} col-span-2`}
					placeholder={t("settings.providers.customBaseUrl")}
					value={form.baseUrl}
					onChange={set("baseUrl")}
				/>
				<p className="col-span-2 text-ui-10 leading-relaxed text-ink-faint">
					{normalizedBaseUrl
						? t("settings.providers.upstreamBaseUrlFixed", { baseUrl: normalizedBaseUrl })
						: t("settings.providers.customBaseUrlHint")}
				</p>
				<Select
					value={form.api}
					options={apiOptions.map((api) => ({ value: api, label: api }))}
					onChange={(api) => update("api", api)}
				/>
				<input
					className={inputClass}
					placeholder={lockId ? t("settings.providers.customKeyKeep") : t("settings.providers.customKey")}
					type="password"
					value={form.apiKey}
					onChange={set("apiKey")}
				/>
			</div>
			<div className="mt-4 border-t border-border pt-3">
				<h4 className="text-ui-11 font-medium text-ink-dim">{t("settings.providers.modelsSection")}</h4>
				<ModelRowsEditor
					rows={form.models}
					onChange={(models) => setForm((f) => ({ ...f, models }))}
					upstream={upstream.models ?? EMPTY_UPSTREAM_MODELS}
					fetching={upstream.loading}
					fetchError={
						upstream.error ?? (upstream.models?.length === 0 ? t("settings.providers.upstreamEmpty") : null)
					}
					onFetch={() => void fetchUpstream()}
				/>
			</div>
			{visibilityProvider && <ModelVisibilityList provider={visibilityProvider} />}
			<div className="mt-4 flex justify-end gap-2.5 border-t border-border pt-4">
				<button
					type="button"
					className="rounded-lg px-3.5 py-2 text-ui-12 text-ink-dim transition-colors hover:bg-hover"
					onClick={onCancel}
				>
					{t("common.cancel")}
				</button>
				<button
					type="button"
					className="rounded-lg bg-ink px-3.5 py-2 text-ui-12 font-medium text-on-ink transition-colors hover:bg-ink-2 disabled:opacity-40"
					onClick={() => void submit()}
					disabled={submitting || !form.id.trim() || !form.baseUrl.trim() || !rowsValid(form.models)}
				>
					{submitting ? t("settings.providers.submitting") : t("common.save")}
				</button>
			</div>
		</div>
	);
}

/** 添加自定义 provider 弹窗 */
export function CustomProviderForm({ onClose }: { onClose: () => void }) {
	const t = useT();
	const addCustom = useSettingsStore((s) => s.addCustom);

	return (
		<ProviderFormDialog title={t("settings.providers.customTitle")} onClose={onClose}>
			<ProviderConfigForm
				initial={EMPTY_FORM}
				onSubmit={async (form) => {
					await addCustom(toInput(form));
					onClose();
				}}
				onCancel={onClose}
			/>
		</ProviderFormDialog>
	);
}

/** 编辑已添加的自定义 provider 表单内容：全字段可改，ID 锁定，Key 留空保持不变 */
export function CustomProviderEditForm({ provider, onDone }: { provider: ProviderInfo; onDone: () => void }) {
	const updateCustom = useSettingsStore((s) => s.updateCustom);

	return (
		<ProviderConfigForm
			initial={{
				...EMPTY_FORM,
				id: provider.id,
				// ProviderInfo.name 缺省回落为 id；无显示名时保持空，让 placeholder 生效
				name: provider.name !== provider.id ? provider.name : "",
				baseUrl: provider.baseUrl ?? "",
				api: provider.api ?? "openai-completions",
				// 只预填已落盘的自定义模型定义（避免把 runtime 全量内置模型写回 models.json）
				models: modelsToRows(provider.customModels ?? []),
			}}
			lockId
			visibilityProvider={provider}
			onSubmit={async (form) => {
				await updateCustom(toInput(form));
				onDone();
			}}
			onCancel={onDone}
		/>
	);
}

/** 编辑自定义 provider 弹窗 */
export function CustomProviderEditDialog({
	provider,
	onDone,
}: {
	provider: ProviderInfo;
	onDone: () => void;
}) {
	const t = useT();
	return (
		<ProviderFormDialog title={t("settings.providers.editCustomTitle")} onClose={onDone}>
			<CustomProviderEditForm provider={provider} onDone={onDone} />
		</ProviderFormDialog>
	);
}

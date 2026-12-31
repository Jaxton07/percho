import {
	type CustomProviderInput,
	duplicateModelIds,
	KNOWN_APIS,
	type ProviderInfo,
	type UpstreamModelInfo,
} from "@percho/shared";
import { useEffect, useMemo, useRef, useState } from "react";
import { useT } from "../../../i18n";
import { errText } from "../../../lib/error-text";
import { inModelDisplayOrder, providerDisplayOrder } from "../../../lib/model-display-order";
import { useSettingsStore } from "../../../stores/settings";
import { Select } from "../../ui/Select";
import { Tooltip } from "../../ui/Tooltip";
import { type ModelRowDraft, ModelRowsEditor } from "./ModelRowsEditor";
import { ModelVisibilityList } from "./ModelVisibilityList";
import { modelsToRows, rowsToModelInputs, rowsValid } from "./model-rows";
import { ProviderFormDialog } from "./ProviderFormDialog";
import { createUpstreamModelsLoader, EMPTY_UPSTREAM_MODELS_STATE } from "./upstream-models-loader";

const EMPTY_UPSTREAM_MODELS: UpstreamModelInfo[] = [];

interface ProviderFormState {
	id: string;
	name: string;
	baseUrl: string;
	api: string;
	/** 逐模型行（id/上下文/输出/思考/图像），提交时经 rowsToModelInputs 转换 */
	models: ModelRowDraft[];
	apiKey: string;
}

function initialForm(provider: ProviderInfo | undefined, order: string[] | undefined): ProviderFormState {
	const models = modelsToRows(provider?.customModels ?? []).map((row, key) => ({ ...row, key }));
	return {
		id: provider?.id ?? "",
		name: provider && provider.name !== provider.id ? provider.name : "",
		baseUrl: provider?.baseUrl ?? "",
		api: provider?.api ?? "openai-completions",
		models: inModelDisplayOrder(models, order, (row) => row.id),
		apiKey: "",
	};
}

function toInput(form: ProviderFormState, preserveDefinitionOrder: boolean): CustomProviderInput {
	const models = preserveDefinitionOrder ? [...form.models].sort((a, b) => a.key - b.key) : form.models;
	return {
		id: form.id,
		name: form.name || undefined,
		baseUrl: form.baseUrl,
		api: form.api,
		models: rowsToModelInputs(models),
		apiKey: form.apiKey || undefined,
	};
}

function sameOrder(a: readonly string[], b: readonly string[]): boolean {
	return a.length === b.length && a.every((id, index) => id === b[index]);
}

const inputClass =
	"w-full rounded-lg border border-border px-2.5 py-1.5 text-ui-12 outline-none focus:border-ink-faint disabled:cursor-not-allowed disabled:text-ink-faint";

/** 自定义 provider 配置表单内容（添加/编辑共用）：id/baseUrl/api/模型列表/Key。外层标题与边框由弹窗提供 */
function ProviderConfigForm({ provider, onDone }: { provider?: ProviderInfo; onDone: () => void }) {
	const t = useT();
	const listUpstreamModels = useSettingsStore((s) => s.listUpstreamModels);
	const addCustom = useSettingsStore((s) => s.addCustom);
	const updateCustom = useSettingsStore((s) => s.updateCustom);
	const setModelDisplayOrder = useSettingsStore((s) => s.setModelDisplayOrder);
	const displayOrders = useSettingsStore((s) => s.modelPrefs?.modelDisplayOrder);
	const providers = useSettingsStore((s) => s.providers);
	const [initialOrder] = useState(() =>
		provider && !provider.overridesBuiltin ? providerDisplayOrder(displayOrders, provider.id) : undefined,
	);
	const [form, setForm] = useState(() => initialForm(provider, initialOrder));
	const committedDefinition = useRef(
		provider ? JSON.stringify(toInput(form, !provider.overridesBuiltin)) : undefined,
	);
	const [lockId, setLockId] = useState(!!provider);
	const [submitting, setSubmitting] = useState(false);
	const [saveError, setSaveError] = useState("");
	const [upstream, setUpstream] = useState(EMPTY_UPSTREAM_MODELS_STATE);
	const providerId = form.id.trim();
	const reorderable = provider
		? !provider.overridesBuiltin
		: !providers.some((item) => item.id === providerId && (!item.custom || item.overridesBuiltin));
	const duplicates = duplicateModelIds(form.models.map((row) => row.id));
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
		setSaveError("");
		const input = toInput(form, reorderable || !provider);
		const definition = JSON.stringify({ ...input, apiKey: undefined });
		try {
			if (definition !== committedDefinition.current || input.apiKey) {
				await (committedDefinition.current === undefined ? addCustom : updateCustom)(input);
				// 偏好保存失败时记住已经成功的定义，重试只发送尚未完成的操作。
				committedDefinition.current = definition;
				setLockId(true);
				if (input.apiKey) setForm((current) => ({ ...current, apiKey: "" }));
			}
			if (reorderable) {
				const shown = form.models.map((row) => row.id.trim()).filter(Boolean);
				const definitionIds = input.models.map((model) => model.id);
				const initialDisplay = inModelDisplayOrder(definitionIds, initialOrder, (id) => id);
				const savedDisplay = inModelDisplayOrder(
					definitionIds,
					providerDisplayOrder(displayOrders, providerId),
					(id) => id,
				);
				if (!sameOrder(shown, initialDisplay) && !sameOrder(shown, savedDisplay)) {
					await setModelDisplayOrder(providerId, sameOrder(shown, definitionIds) ? [] : shown);
				}
			}
			onDone();
		} catch (error) {
			setSaveError(errText(error) ?? t("settings.providers.saveFailed"));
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
		<fieldset disabled={submitting} className="min-w-0">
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
					reorderable={reorderable}
					upstream={upstream.models ?? EMPTY_UPSTREAM_MODELS}
					fetching={upstream.loading}
					fetchError={
						upstream.error ?? (upstream.models?.length === 0 ? t("settings.providers.upstreamEmpty") : null)
					}
					onFetch={() => void fetchUpstream()}
				/>
				{duplicates.length > 0 && (
					<p role="alert" className="mt-2 text-ui-11 text-err">
						{t("settings.providers.duplicateModelIds", { ids: duplicates.join(", ") })}
					</p>
				)}
			</div>
			{provider && <ModelVisibilityList provider={provider} />}
			{saveError && (
				<p role="alert" className="mt-3 text-ui-11 text-err">
					{saveError}
				</p>
			)}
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
					onClick={() => void submit()}
					disabled={
						submitting ||
						!providerId ||
						!form.baseUrl.trim() ||
						duplicates.length > 0 ||
						!rowsValid(form.models)
					}
				>
					{submitting ? t("settings.providers.submitting") : t("common.save")}
				</button>
			</div>
		</fieldset>
	);
}

/** 添加自定义 provider 弹窗 */
export function CustomProviderForm({ onClose }: { onClose: () => void }) {
	const t = useT();

	return (
		<ProviderFormDialog title={t("settings.providers.customTitle")} onClose={onClose}>
			<ProviderConfigForm onDone={onClose} />
		</ProviderFormDialog>
	);
}

/** 编辑已添加的自定义 provider 表单内容：全字段可改，ID 锁定，Key 留空保持不变 */
export function CustomProviderEditForm({ provider, onDone }: { provider: ProviderInfo; onDone: () => void }) {
	return <ProviderConfigForm key={provider.id} provider={provider} onDone={onDone} />;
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

import { useEffect, useRef, useState } from "react";
import { getExecutionApi } from "../../environment-api";
import { useEnvironment } from "../../environment-context";
import { useT } from "../../i18n";
import { CheckIcon, EyeIcon, EyeOffIcon } from "../icons";
import { Button } from "../ui/Button";
import { HintIcon } from "./HintIcon";

const inputBase =
	"rounded-lg border border-border px-2.5 py-1.5 text-ui-12 outline-none focus:border-ink-faint disabled:cursor-not-allowed disabled:text-ink-faint";
const FIELD_CLASS = "w-[360px]";

/** 已保存 key 的掩码：大圆点表示有值；「显示」只补出末 4 位，完整 key 不回显 */
const MASK = "●●●●●●●●●●●●";
const MASK_PREFIX = "●●●●●●●●";

/**
 * 模型 → 子代理与工具 里的联网搜索卡片：内置 web_search 的独立端点/凭据（只支持 DeepSeek Search API）。
 * 有 key 工具才出现；端点留空走官方地址。常见用法是聊天走自建网关、搜索单独指到官方。
 * 已保存的 key 不可回显：未编辑时显示掩码，点输入框进入编辑态，清空后保存即删除。
 */
export function WebSearchCard() {
	const t = useT();
	const environment = useEnvironment();
	const [baseUrl, setBaseUrl] = useState("");
	const [draft, setDraft] = useState("");
	const [hasKey, setHasKey] = useState(false);
	const [keyHint, setKeyHint] = useState<string | undefined>(undefined);
	const [editing, setEditing] = useState(false);
	// 只有真的输入过才在保存时改写 key：点一下输入框又没输，不应该把已存 key 删掉
	const [dirty, setDirty] = useState(false);
	const [reveal, setReveal] = useState(false);
	const [saving, setSaving] = useState(false);
	const [saved, setSaved] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const savedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

	useEffect(() => {
		let active = true;
		void getExecutionApi(environment)
			.getWebSearch()
			.then((settings) => {
				if (!active) return;
				setBaseUrl(settings.baseUrl);
				setHasKey(settings.hasKey);
				setKeyHint(settings.keyHint);
			})
			.catch((cause: unknown) => {
				if (active) setError(cause instanceof Error ? cause.message : String(cause));
			});
		return () => {
			active = false;
			if (savedTimer.current) clearTimeout(savedTimer.current);
		};
	}, [environment]);

	const flashSaved = () => {
		setSaved(true);
		if (savedTimer.current) clearTimeout(savedTimer.current);
		savedTimer.current = setTimeout(() => setSaved(false), 1600);
	};

	const submit = async () => {
		setSaving(true);
		setError(null);
		try {
			// 只保存端点时不动 key；输入过才把输入框内容当新 key（清空 = 删除）
			await getExecutionApi(environment).setWebSearch(
				dirty ? { baseUrl, apiKey: draft.trim() } : { baseUrl },
			);
			const settings = await getExecutionApi(environment).getWebSearch();
			setHasKey(settings.hasKey);
			setKeyHint(settings.keyHint);
			setEditing(false);
			setDirty(false);
			setDraft("");
			setReveal(false);
			flashSaved();
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setSaving(false);
		}
	};

	// 揭示时保留掩码再补末 4 位：一眼看出是「部分显示」，不会误以为 key 只有这么长
	const revealed = keyHint ? `${MASK_PREFIX}${keyHint}` : MASK;
	const value = editing ? draft : hasKey ? (reveal ? revealed : MASK) : "";

	return (
		<div>
			<h3 className="mb-2 text-ui-15 font-medium text-ink">{t("settings.webSearch.title")}</h3>
			<section className="w-full rounded-xl border border-border bg-surface p-4">
				<div className="flex flex-col gap-3">
					<div className="flex flex-col gap-1">
						<span className="text-ui-12 text-ink-dim">{t("settings.webSearch.endpoint")}</span>
						<div className="flex items-center gap-3">
							<input
								className={`${inputBase} ${FIELD_CLASS}`}
								placeholder="https://api.deepseek.com"
								value={baseUrl}
								onChange={(e) => setBaseUrl(e.target.value)}
								disabled={saving}
							/>
							<span className="text-ui-11 text-ink-faint">{t("settings.webSearch.hint")}</span>
						</div>
					</div>
					<div className="flex flex-col gap-1">
						<span className="flex items-center gap-1.5 text-ui-12 text-ink-dim">
							{t("settings.webSearch.key")}
							{hasKey && <HintIcon label={t("settings.webSearch.savedKeyNote")} />}
						</span>
						<div className="flex items-center gap-2">
							<span className={`relative block ${FIELD_CLASS}`}>
								<input
									type={editing && !reveal ? "password" : "text"}
									className={`${inputBase} w-full pr-9 ${editing ? "" : "placeholder:text-ink"}`}
									placeholder={editing ? t("settings.webSearch.keyPlaceholder") : ""}
									value={value}
									readOnly={!editing}
									onFocus={() => setEditing(true)}
									onBlur={() => {
										if (!dirty) setEditing(false);
									}}
									onChange={(e) => {
										setDraft(e.target.value);
										setDirty(true);
									}}
									disabled={saving}
								/>
								<Button
									variant="ghost"
									size="sm"
									className="absolute top-1/2 right-1 -translate-y-1/2"
									onClick={() => setReveal((current) => !current)}
									aria-label={t(reveal ? "settings.webSearch.hideHint" : "settings.webSearch.showHint")}
									title={t(reveal ? "settings.webSearch.hideHint" : "settings.webSearch.showHint")}
								>
									{reveal ? <EyeOffIcon size={16} /> : <EyeIcon size={16} />}
								</Button>
							</span>
							{saved && <CheckIcon className="ml-auto text-ink-faint" />}
							<Button
								variant="primary"
								size="sm"
								className={saved ? "" : "ml-auto"}
								onClick={() => void submit()}
								disabled={saving}
							>
								{saving ? t("settings.providers.submitting") : t("common.save")}
							</Button>
						</div>
					</div>
					{error && (
						<p role="alert" className="text-ui-11 text-danger">
							{error}
						</p>
					)}
				</div>
			</section>
		</div>
	);
}

import { useEffect, useRef, useState } from "react";
import { getExecutionApi } from "../../environment-api";
import { useEnvironment } from "../../environment-context";
import { useT } from "../../i18n";
import { CheckIcon, EyeIcon, EyeOffIcon, TrashIcon } from "../icons";

const inputClass =
	"w-full rounded-lg border border-border px-2.5 py-1.5 text-ui-12 outline-none focus:border-ink-faint disabled:cursor-not-allowed disabled:text-ink-faint";
const iconButtonClass =
	"rounded-lg p-1.5 text-ink-dim transition-colors hover:bg-hover hover:text-ink disabled:opacity-40";

/** 已保存 key 的掩码：星号表示已存，眼睛切换末 4 位提示 */
const MASK = "••••••••••••";

/**
 * 设置 → 联网搜索：内置 web_search 的独立端点/凭据。
 * 留空表示跟随 deepseek provider；常见用法是聊天走自建网关、搜索单独指到官方端点。
 */
export function WebSearchPanel() {
	const t = useT();
	const environment = useEnvironment();
	const [baseUrl, setBaseUrl] = useState("");
	const [draft, setDraft] = useState("");
	const [hasKey, setHasKey] = useState(false);
	const [keyHint, setKeyHint] = useState<string | undefined>(undefined);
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

	const submit = async (input: { apiKey?: string; clearKey?: boolean }) => {
		setSaving(true);
		setError(null);
		try {
			await getExecutionApi(environment).setWebSearch({ baseUrl, ...input });
			const settings = await getExecutionApi(environment).getWebSearch();
			setHasKey(settings.hasKey);
			setKeyHint(settings.keyHint);
			setDraft("");
			setReveal(false);
			flashSaved();
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setSaving(false);
		}
	};

	// 已保存时把掩码画成「已填入的值」（正常字色 + 字距），未保存时留空由字段名说明
	const placeholder = hasKey ? (reveal && keyHint ? `…${keyHint}` : MASK) : "";

	return (
		<div className="flex max-w-[360px] flex-col gap-4">
			<label className="flex flex-col gap-1">
				<span className="text-ui-12 text-ink-dim">{t("settings.webSearch.endpoint")}</span>
				<input
					className={inputClass}
					placeholder="https://api.deepseek.com"
					value={baseUrl}
					onChange={(e) => setBaseUrl(e.target.value)}
					disabled={saving}
				/>
			</label>
			<label className="flex flex-col gap-1">
				<span className="text-ui-12 text-ink-dim">{t("settings.webSearch.key")}</span>
				<span className="relative block">
					<input
						type={reveal ? "text" : "password"}
						className={`${inputClass} pr-9 placeholder:text-ink ${hasKey ? "placeholder:tracking-[0.18em]" : ""}`}
						placeholder={placeholder}
						value={draft}
						onChange={(e) => setDraft(e.target.value)}
						disabled={saving}
					/>
					<button
						type="button"
						className={`${iconButtonClass} absolute top-1/2 right-1 -translate-y-1/2`}
						onClick={() => setReveal((value) => !value)}
						aria-label={t(reveal ? "settings.webSearch.hideKey" : "settings.webSearch.showKey")}
						title={t(reveal ? "settings.webSearch.hideKey" : "settings.webSearch.showKey")}
					>
						{reveal ? <EyeOffIcon /> : <EyeIcon />}
					</button>
				</span>
			</label>
			<div className="flex items-center justify-between gap-2">
				<span className="text-ui-11 text-ink-faint">{t("settings.webSearch.hint")}</span>
				<span className="flex shrink-0 items-center gap-1">
					{hasKey && (
						<button
							type="button"
							className={iconButtonClass}
							onClick={() => void submit({ clearKey: true })}
							aria-label={t("settings.webSearch.removeKey")}
							title={t("settings.webSearch.removeKey")}
							disabled={saving}
						>
							<TrashIcon />
						</button>
					)}
					<button
						type="button"
						className="rounded-lg bg-ink px-3 py-1.5 text-ui-12 font-medium text-on-ink transition-colors hover:bg-ink-2 disabled:opacity-40"
						onClick={() => void submit({ apiKey: draft.trim() || undefined })}
						disabled={saving}
					>
						{saving ? t("settings.providers.submitting") : t("common.save")}
					</button>
					{saved && <CheckIcon className="text-ink-faint" />}
				</span>
			</div>
			{error && (
				<p role="alert" className="text-ui-11 text-danger">
					{error}
				</p>
			)}
		</div>
	);
}

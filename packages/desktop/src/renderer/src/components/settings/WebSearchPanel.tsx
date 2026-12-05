import { useEffect, useState } from "react";
import { getExecutionApi } from "../../environment-api";
import { useEnvironment } from "../../environment-context";
import { useT } from "../../i18n";

const inputClass =
	"w-full rounded-lg border border-border px-2.5 py-1.5 text-ui-12 outline-none focus:border-ink-faint disabled:cursor-not-allowed disabled:text-ink-faint";

/**
 * 设置 → 联网搜索：内置 web_search 的独立端点/凭据。
 * 留空表示跟随 deepseek provider；常见用法是聊天走自建网关、搜索单独指到官方端点。
 */
export function WebSearchPanel() {
	const t = useT();
	const environment = useEnvironment();
	const [baseUrl, setBaseUrl] = useState("");
	const [apiKey, setApiKey] = useState("");
	const [hasKey, setHasKey] = useState(false);
	const [saving, setSaving] = useState(false);
	const [notice, setNotice] = useState<"saved" | "cleared" | null>(null);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		let active = true;
		void getExecutionApi(environment)
			.getWebSearch()
			.then((settings) => {
				if (!active) return;
				setBaseUrl(settings.baseUrl);
				setHasKey(settings.hasKey);
			})
			.catch((cause: unknown) => {
				if (active) setError(cause instanceof Error ? cause.message : String(cause));
			});
		return () => {
			active = false;
		};
	}, [environment]);

	const submit = async (input: { apiKey?: string; clearKey?: boolean }) => {
		setSaving(true);
		setNotice(null);
		setError(null);
		try {
			await getExecutionApi(environment).setWebSearch({ baseUrl, ...input });
			const settings = await getExecutionApi(environment).getWebSearch();
			setHasKey(settings.hasKey);
			setApiKey("");
			setNotice(input.clearKey ? "cleared" : "saved");
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setSaving(false);
		}
	};

	return (
		<div className="flex flex-col gap-4">
			<div>
				<h3 className="text-ui-13 font-medium text-ink">{t("settings.webSearch.title")}</h3>
				<p className="mt-0.5 text-ui-11 text-ink-faint">{t("settings.webSearch.hint")}</p>
			</div>
			<div>
				<label className="text-ui-12 text-ink-dim" htmlFor="web-search-endpoint">
					{t("settings.webSearch.endpoint")}
				</label>
				<input
					id="web-search-endpoint"
					className={`mt-1 ${inputClass}`}
					placeholder={t("settings.webSearch.endpointPlaceholder")}
					value={baseUrl}
					onChange={(e) => setBaseUrl(e.target.value)}
					disabled={saving}
				/>
			</div>
			<div>
				<label className="text-ui-12 text-ink-dim" htmlFor="web-search-key">
					{t("settings.webSearch.key")}
				</label>
				<input
					id="web-search-key"
					type="password"
					className={`mt-1 ${inputClass}`}
					placeholder={hasKey ? t("settings.webSearch.keyKeep") : t("settings.webSearch.keyPlaceholder")}
					value={apiKey}
					onChange={(e) => setApiKey(e.target.value)}
					disabled={saving}
				/>
				<p className="mt-1 text-ui-11 text-ink-faint">
					{hasKey ? t("settings.webSearch.keySaved") : t("settings.webSearch.keyMissing")}
				</p>
			</div>
			<div className="flex items-center justify-end gap-2">
				{hasKey && (
					<button
						type="button"
						className="rounded-lg px-3 py-1.5 text-ui-12 text-ink-dim transition-colors hover:bg-hover disabled:opacity-40"
						onClick={() => void submit({ clearKey: true })}
						disabled={saving}
					>
						{t("settings.webSearch.clearKey")}
					</button>
				)}
				<button
					type="button"
					className="rounded-lg bg-ink px-3 py-1.5 text-ui-12 font-medium text-on-ink transition-colors hover:bg-ink-2 disabled:opacity-40"
					onClick={() => void submit({ apiKey: apiKey.trim() || undefined })}
					disabled={saving}
				>
					{saving ? t("settings.providers.submitting") : t("common.save")}
				</button>
			</div>
			{notice && (
				<p role="status" className="text-right text-ui-11 text-ink-faint">
					{t(notice === "saved" ? "settings.webSearch.saved" : "settings.webSearch.cleared")}
				</p>
			)}
			{error && (
				<p role="alert" className="text-right text-ui-11 text-danger">
					{error}
				</p>
			)}
		</div>
	);
}

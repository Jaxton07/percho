import { useHostData, useLanguage } from "@percho/plugin-api";
import { memo } from "react";

const labels = {
	zh: {
		title: "会话用量",
		input: "输入 token",
		output: "输出 token",
		cacheRead: "缓存读取 token",
		cacheWrite: "缓存写入 token",
		cost: "估算费用（美元）",
		loading: "正在读取会话用量…",
		unavailable: "会话用量不可用",
		error: "读取会话用量失败",
		refreshing: "正在刷新…",
		updated: "已更新",
	},
	en: {
		title: "Session usage",
		input: "Input tokens",
		output: "Output tokens",
		cacheRead: "Cache read tokens",
		cacheWrite: "Cache write tokens",
		cost: "Estimated cost (USD)",
		loading: "Loading session usage…",
		unavailable: "Session usage unavailable",
		error: "Could not read session usage",
		refreshing: "Refreshing…",
		updated: "Updated",
	},
};

export const SessionUsageMeter = memo(function SessionUsageMeter() {
	const usage = useHostData("sessionUsage");
	const language = useLanguage();
	const text = labels[language];
	const format = new Intl.NumberFormat(language);
	const usd = new Intl.NumberFormat(language, {
		style: "currency",
		currency: "USD",
		currencyDisplay: "narrowSymbol",
		maximumFractionDigits: 6,
	});

	return (
		<section
			className="pointer-events-auto min-w-40 rounded-lg border border-border bg-surface px-3 py-2 text-xs text-ink shadow-soft"
			aria-label={text.title}
		>
			<div className="font-medium">{text.title}</div>
			{usage.status === "ready" ? (
				<>
					<dl className="mt-1 space-y-1">
						{[
							[text.input, format.format(usage.data.inputTokens)],
							[text.output, format.format(usage.data.outputTokens)],
							[
								text.cacheRead,
								usage.data.cacheReadTokens === null ? "—" : format.format(usage.data.cacheReadTokens),
							],
							[
								text.cacheWrite,
								usage.data.cacheWriteTokens === null ? "—" : format.format(usage.data.cacheWriteTokens),
							],
							[text.cost, usd.format(usage.data.cost)],
						].map(([label, value]) => (
							<div key={label} className="flex justify-between gap-4">
								<dt className="text-ink-2">{label}</dt>
								<dd className="tabular-nums">{value}</dd>
							</div>
						))}
					</dl>
					<div className="mt-1 text-ink-faint" role="status">
						{usage.refreshing ? (
							text.refreshing
						) : (
							<>
								{text.updated}{" "}
								<time dateTime={new Date(usage.updatedAt).toISOString()}>
									{new Date(usage.updatedAt).toLocaleTimeString(language)}
								</time>
							</>
						)}
					</div>
				</>
			) : (
				<div className="mt-1 text-ink-2" role="status">
					{text[usage.status]}
				</div>
			)}
		</section>
	);
});

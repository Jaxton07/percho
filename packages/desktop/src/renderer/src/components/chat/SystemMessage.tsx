import { truncateDetail } from "@percho/shared";
import { type ReactNode, useState } from "react";
import { useT } from "../../i18n";
import type { UIMessage } from "../../stores/transcript";
import { ErrorCard } from "./ErrorCard";

/** 系统提示：频道唤醒用轻量文本行；上下文压缩保留分割线，完成后可展开摘要。 */
export function SystemMessage({ message }: { message: Extract<UIMessage, { kind: "system" }> }) {
	const t = useT();
	const [expanded, setExpanded] = useState(false);
	const compact = message.compact;
	if (message.goalCompleted !== undefined) {
		return (
			<details className="text-ui-12 text-ink-dim">
				<summary className="w-fit cursor-pointer rounded-md px-1.5 py-0.5 hover:bg-hover hover:text-ink">
					{t("goal.historyCompleted")}
				</summary>
				<p className="px-1.5 pt-1 break-words whitespace-pre-wrap select-text">{message.goalCompleted}</p>
			</details>
		);
	}
	if (!compact) {
		if (message.channelWake) {
			return (
				<div className="py-0.5 text-left font-mono text-ui-13 font-semibold break-words text-ink-dim">
					{t("channelWake.continued", { topics: message.channelWake.topics.join(", ") })}
				</div>
			);
		}
		const mutex = message.mutex;
		if (mutex) {
			const fileName = mutex.extensionPath.split(/[\\/]/).pop() ?? mutex.extensionPath;
			return (
				<CompactionDivider>
					{t("message.subagent.mutex", { path: fileName, tools: mutex.tools.join(", ") })}
				</CompactionDivider>
			);
		}
		return <CompactionDivider>{message.text}</CompactionDivider>;
	}
	const reason = compact.reason ? ` · ${t(`compaction.reason.${compact.reason}`)}` : "";

	if (compact.status === "running") {
		return (
			<CompactionDivider>
				<span className="h-3 w-3 animate-spin rounded-full border-2 border-border-strong border-t-ink-dim" />
				<span>
					{t("compaction.running")}
					{reason}
				</span>
			</CompactionDivider>
		);
	}
	if (compact.status === "cancelled") {
		return (
			<CompactionDivider>
				{t("compaction.cancelled")}
				{reason}
			</CompactionDivider>
		);
	}
	if (compact.status === "error") {
		return (
			<ErrorCard
				title={t("compaction.errorTitle")}
				severity={/^nothing to compact\b/i.test(compact.errorMessage ?? "") ? "warning" : "error"}
				detail={compact.errorMessage ? truncateDetail(compact.errorMessage) : undefined}
			/>
		);
	}
	// 实时事件带压缩前/后两个数；历史回放只有压缩前（压缩后估值不落盘）
	const tokens =
		compact.tokensBefore == null
			? ""
			: compact.tokensAfter != null
				? ` · ${formatTokens(compact.tokensBefore)} → ${formatTokens(compact.tokensAfter)}`
				: ` · ${t("compaction.tokensBefore", { tokens: formatTokens(compact.tokensBefore) })}`;
	return (
		<div>
			<CompactionDivider>
				<span>
					{t("compaction.done")}
					{reason}
					{tokens}
				</span>
				{compact.summary && (
					<button
						type="button"
						className="transition-colors hover:text-ink-2"
						onClick={() => setExpanded((v) => !v)}
					>
						{t("compaction.summary")} {expanded ? "▴" : "▾"}
					</button>
				)}
			</CompactionDivider>
			{expanded && compact.summary && (
				<p className="mx-auto max-w-[560px] px-3 pb-1 text-center text-ui-12 leading-relaxed break-words text-ink-dim select-text">
					{compact.summary}
				</p>
			)}
		</div>
	);
}

function CompactionDivider({
	children,
	className = "text-ink-faint",
}: {
	children: ReactNode;
	className?: string;
}) {
	return (
		<div
			className={`flex items-center gap-3 py-1 text-ui-12 leading-[calc(1_/_0.75)] select-none ${className}`}
		>
			<span className="h-px flex-1 bg-border" />
			<span className="flex items-center gap-2">{children}</span>
			<span className="h-px flex-1 bg-border" />
		</div>
	);
}

function formatTokens(n: number): string {
	if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
	return String(n);
}

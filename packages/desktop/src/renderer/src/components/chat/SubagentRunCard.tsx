import { isActiveSubagent } from "@percho/shared";
import { memo } from "react";
import { SubagentAvatar } from "../../../../chat-presentation/subagent-avatar/SubagentAvatar";
import { useT } from "../../i18n";
import { withSessionSlide } from "../../lib/session-page-slide";
import { useSessionsStore } from "../../stores/sessions";
import type { SubagentRunUi } from "../../stores/transcript";
import { SUBAGENT_STATUS_KEYS, sameSubagentRow } from "./subagent-status";

/** 子代理头像 + 标题；活动态使用波浪点，终态使用状态点。 */
const SubagentRunRow = memo(
	function SubagentRunRow({ run, index }: { run: SubagentRunUi; index: number }) {
		const t = useT();
		// 走统一入口：它同步捕获父目标并只在「仍是最新导航意图」时记下返回关系（spec D4）
		const openSubagentSession = useSessionsStore((s) => s.openSubagentSession);

		// runner 创建会话文件后即回填 sessionFile；运行中同样允许打开只读检视页。
		const clickable = run.sessionFile != null;
		const active = isActiveSubagent(run.status === "error" ? "failed" : run.status);
		const statusLabel = t(
			run.shortId && run.status === "done" ? "message.subagent.finished" : SUBAGENT_STATUS_KEYS[run.status],
		);
		const label = run.title
			? `${run.shortId ? `${run.shortId} · ` : ""}${run.title}`
			: `${t("message.subagent.worker")} ${index}`;

		return (
			<button
				type="button"
				disabled={!clickable}
				aria-label={run.title ? `${label} · ${statusLabel}` : undefined}
				// 推入过渡：子代理页从右向左滑入（父页同时向左滑出，见 lib/session-page-slide.ts）
				onClick={() => {
					if (!clickable || !run.sessionFile) return;
					void withSessionSlide("push", () => openSubagentSession(run.sessionFile as string));
				}}
				className={`flex w-fit min-w-0 max-w-full items-center gap-2.5 py-1 text-left text-ink-dim ${
					clickable ? "cursor-pointer hover:text-ink focus-visible:text-ink" : "cursor-default"
				} px-1.5 transition-colors`}
			>
				<SubagentAvatar identity={run.shortId ?? run.sessionFile ?? run.key} status={run.status} />
				<span className="min-w-0 truncate text-ui-13 font-semibold">{label}</span>
				<span className="subagent-slot shrink-0">
					<span
						className="subagent-cap"
						data-state={run.status}
						data-active={active || undefined}
						role="img"
						aria-label={statusLabel}
					>
						{active && (
							<span className="subagent-dots" aria-hidden="true">
								<i />
								<i />
								<i />
							</span>
						)}
					</span>
				</span>
			</button>
		);
	},
	(a, b) => a.index === b.index && sameSubagentRow(a.run, b.run),
);

/** subagent 独立行：子代理调用结果（工作中/完成/失败 + 点击打开子会话），不进工具折叠区 */
export function SubagentRunCard({ runs }: { runs: SubagentRunUi[] }) {
	return (
		<div className="mt-1 min-w-0">
			{runs.map((run, i) => (
				<div key={run.key} className="min-w-0">
					<SubagentRunRow run={run} index={i + 1} />
				</div>
			))}
		</div>
	);
}

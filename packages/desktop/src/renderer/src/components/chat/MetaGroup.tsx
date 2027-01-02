import { AudioWaveIcon, ChevronRightIcon } from "@icons";
import { dotsFromItems, type MetaDot, type MetaItem, summarizeCategories } from "@percho/shared";
import { Fragment, memo, useMemo } from "react";
import { ThinkingOrb } from "thinking-orbs";
import { summaryLabel } from "../../../../chat-presentation/labels";
import { useT } from "../../i18n";
import { thinkingViewKey } from "../../lib/session-view-keys";
import { DeferredDetails } from "../ui/DeferredDetails";
import { SelectableText } from "../ui/SelectableText";
import { ActivityStatusRow } from "./ActivityStatusRow";
import { AskUserReceiptView } from "./AskUserReceiptView";
import { ChartCard } from "./chart/ChartCard";
import { ErrorCard } from "./ErrorCard";
import { ToolCallCard } from "./ToolCallCard";
import { type ActiveSubagent, useActivityStatus } from "./use-activity-status";
import { useShownWorking } from "./use-shown-working";

export type { MetaItem };

/** 思考过程行（内层折叠，与 tool call 行同风格） */
const ThinkingRow = memo(function ThinkingRow({ thinking, viewKey }: { thinking: string; viewKey: string }) {
	const t = useT();
	return (
		<DeferredDetails
			viewKey={viewKey}
			className="group/dets drawer-details"
			summaryClassName="group/row flex cursor-pointer items-center gap-2 py-0.5 select-none [&::-webkit-details-marker]:hidden"
			summary={
				<>
					<span className="shrink-0 text-ui-13 font-semibold text-ink-faint transition-colors group-hover/row:text-ink">
						{t("message.thinking")}
					</span>
					<ChevronRightIcon
						size={10}
						className="shrink-0 text-ink-faint opacity-0 transition-[opacity,transform,color] group-hover/row:opacity-100 group-hover/row:text-ink-2 group-open/dets:rotate-90"
					/>
				</>
			}
			bodyClassName="py-1 pl-4 text-ui-13 leading-relaxed whitespace-pre-wrap break-words text-ink-dim select-text"
		>
			{() => <SelectableText text={thinking} />}
		</DeferredDetails>
	);
});
/** 圆点样式：done = 实心 ink-dim（与 worked 态标题同色，弱化存在感），error = 琥珀 warn token，running = 空心呼吸（globals.css meta-dot-running）；4px 小点紧密成串 */
function dotClass(state: MetaDot["state"]): string {
	const base = "h-1 w-1 shrink-0 rounded-full";
	if (state === "running") return `${base} meta-dot-running`;
	return state === "error" ? `${base} bg-warn` : `${base} bg-ink-dim`;
}

/**
 * 外层折叠组：聚合多条非正文消息的思考/工具。
 * 标题行：working 期 = 当前思考标签或工具名 + 连续粒子带；worked 期 = 分类统计单行
 * （读取/编辑/探索/搜索/执行命令，未知工具按原名计数；无工具时回退 Worked 标签）。
 * 其下圆点行按 tool call 逐粒追加（done 实心 ink / error 灰 / running 空心呼吸），working 期
 * 实时、结束后随 items 冻结，展开组时隐藏。展开区为完整思考行/工具卡。
 * endImmediately：组被正文边界切分（streaming.text 在输出）或 run 已终结 → working 信号消失时
 * 立即结束，不做滞后缓冲；否则（turn/工具间隙）滞后 HYSTERESIS_MS 防闪烁
 */
/**
 * memo 比较器：items 元素逐一身份比较（历史 MetaItem 由 chat-rows 的 WeakMap 缓存保证引用稳定；
 * 数组本身每次重建，不能比数组身份）。working/endImmediately/subagentCount 为原始值。
 * 语言切换不受影响：useT/i18n 订阅在组件内部，父级 memo 拦不住也不需要拦。
 */
function metaGroupPropsEqual(
	a: {
		items: MetaItem[];
		working: boolean;
		endImmediately?: boolean;
		subagentCount?: number;
		activeSubagent?: ActiveSubagent;
		viewKey?: string;
	},
	b: {
		items: MetaItem[];
		working: boolean;
		endImmediately?: boolean;
		subagentCount?: number;
		activeSubagent?: ActiveSubagent;
		viewKey?: string;
	},
): boolean {
	if (
		a.viewKey !== b.viewKey ||
		a.working !== b.working ||
		a.endImmediately !== b.endImmediately ||
		a.subagentCount !== b.subagentCount ||
		a.activeSubagent?.id !== b.activeSubagent?.id ||
		a.activeSubagent?.sourceId !== b.activeSubagent?.sourceId ||
		a.activeSubagent?.blockIndex !== b.activeSubagent?.blockIndex ||
		a.items.length !== b.items.length
	)
		return false;
	for (let i = 0; i < a.items.length; i++) {
		if (a.items[i] !== b.items[i]) return false;
	}
	return true;
}

export const MetaGroup = memo(function MetaGroup({
	items,
	working,
	endImmediately = false,
	subagentCount = 0,
	activeSubagent,
	viewKey,
}: {
	items: MetaItem[];
	working: boolean;
	endImmediately?: boolean;
	/** 该组派生的子代理数（统计行正向显示「子代理 ×N」；由 MessageList 按组归属计算） */
	subagentCount?: number;
	activeSubagent?: ActiveSubagent;
	viewKey?: string;
}) {
	const t = useT();
	const count = items.reduce((n, item) => n + (item.thinking ? 1 : 0) + item.tools.length, 0);
	// 圆点序列：组内工具按到达顺序展开（working 期实时追加；组结束后随 items 冻结在原位）
	const dots = useMemo(() => dotsFromItems(items), [items]);
	// 分类汇总：worked 态标题行（working 期不显示；展开组时标题仍在）
	const segments = useMemo(() => summarizeCategories(items, subagentCount), [items, subagentCount]);

	// 滞后缓冲：working 信号消失后需保持缓冲才显示 worked（turn 间隙内不闪烁）；
	const shownWorking = useShownWorking(working, endImmediately);

	const content = () =>
		items.flatMap((item, i) => [
			item.thinking ? (
				<ThinkingRow
					key={thinkingViewKey(item.sourceId, viewKey, i)}
					thinking={item.thinking}
					viewKey={thinkingViewKey(item.sourceId, viewKey, i)}
				/>
			) : null,
			...item.tools.map((tool) => <ToolCallCard key={tool.key} tool={tool} />),
		]);
	const activity = useActivityStatus(items, shownWorking, activeSubagent);

	/** 单条已结束（如正文前的思考）直接裸行展示，不套 "已完成 · 1" 外壳；-mb-4 与包装组一致：
	 * 与后续正文净距 8px（容器 gap-6 - 16px），单行/成组间距统一 */
	// 纯子代理调用不带普通 tool/thinking，仍须保留折叠状态行作为卡片的时间锚点。
	// show_image 即使是唯一工具也只放在折叠明细，不能走单条裸行展示。
	const hasShowImage = items.some((item) => item.tools.some((tool) => tool.name === "show_image"));
	const charts = useMemo(
		() =>
			items.flatMap((item) =>
				item.tools.flatMap((tool) => {
					if (tool.name !== "show_chart" || tool.state !== "done") return [];
					return tool.chart
						? [<ChartCard key={`${viewKey ?? ""}:${tool.key}`} chart={tool.chart} />]
						: [<ErrorCard key={tool.key} title={t("tool.chart.displayError")} severity="error" />];
				}),
			),
		[items, t, viewKey],
	);
	// 问答回执与图表同位：组下方、折叠之外（工具报错时 reducer 不写回执）
	const receipts = items.flatMap((item) =>
		item.tools.flatMap((tool) =>
			tool.askUser ? [<AskUserReceiptView key={`receipt:${tool.key}`} receipt={tool.askUser} />] : [],
		),
	);
	const showWrapper = count >= 2 || shownWorking || subagentCount > 0 || hasShowImage;
	if (!showWrapper) {
		return (
			<div className="-mb-4 flex flex-col gap-1.5">
				{content()}
				{charts}
				{receipts}
			</div>
		);
	}

	return (
		// -mb-4：抵消容器 gap-6 的一部分，折叠行与后续正文净距 8px（成组与单行一致）
		<div className="-mb-4">
			<DeferredDetails
				viewKey={viewKey ? `meta:${viewKey}` : undefined}
				className="group/outer peer drawer-details"
				summaryClassName="group/row flex cursor-pointer select-none flex-col [&::-webkit-details-marker]:hidden"
				summary={
					<>
						{/* 固定粒子区域高度，活动名称原位更新，不创建新旧预览行。 */}
						<div className="flex min-h-6 w-full items-center gap-2 py-0.5">
							{shownWorking ? (
								<>
									<div className="shrink-0">
										<ThinkingOrb state="connecting" size={20} paused={false} />
									</div>
									<ActivityStatusRow {...activity} scope={viewKey} />
								</>
							) : segments.length > 0 ? (
								/* worked 态标题 = 分类统计（原展开区速读行提上来）；单行截断，hover 变色提示可展开 */
								<span className="min-w-0 flex-1 truncate text-ui-13 text-ink-dim transition-colors group-hover/row:text-ink">
									{segments.map((seg, i) => (
										<Fragment key={seg.key}>
											{i > 0 && <span className="opacity-50"> · </span>}
											{seg.category === "audio" && (
												<AudioWaveIcon className="mr-1 inline-block align-[-0.18em]" />
											)}
											{summaryLabel(t, seg)}
										</Fragment>
									))}
								</span>
							) : (
								<span className="text-ui-14 font-bold text-ink-dim transition-colors group-hover/row:text-ink">
									{t("message.worked")}
								</span>
							)}
						</div>
						{/* 圆点行：一次 tool call 一粒（running 空心呼吸 → done 实心 ink-dim / error ink-faint），working 期实时追加、
					    结束后随 items 冻结原位；超长 flex-wrap 换行；展开组时隐藏（展开区有完整工具卡）。
					    左缘与状态行（orb/标签）对齐；gap-1 紧密成串（密度感） */}
						{dots.length > 0 && (
							<div className="mb-0.5 flex flex-wrap gap-1 py-0.5 group-open/outer:hidden">
								{dots.map((dot) => (
									<span key={dot.key} className={dotClass(dot.state)} />
								))}
							</div>
						)}
					</>
				}
				bodyClassName="flex flex-col gap-1.5 py-1"
			>
				{content}
			</DeferredDetails>
			{charts.length > 0 && <div className="mt-3 flex flex-col gap-3">{charts}</div>}
			{receipts.length > 0 && <div className="mt-1.5 flex flex-col gap-3">{receipts}</div>}
		</div>
	);
}, metaGroupPropsEqual);

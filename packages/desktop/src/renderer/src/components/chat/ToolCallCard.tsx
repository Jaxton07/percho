import { AudioWaveIcon, ChevronRightIcon } from "@icons";
import { ASK_USER_TOOL_NAME } from "@percho/shared";
import { memo, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useT } from "../../i18n";
import type { UIToolCall } from "../../stores/transcript";
import { DeferredDetails, SessionViewContext } from "../ui/DeferredDetails";
import { SelectableText } from "../ui/SelectableText";
import { MemoryReceipt } from "./MemoryReceipt";
import { AudioLabel } from "./media/AudioLabel";
import { Player } from "./media/Player";
import { audioSummary, toolCardLabel } from "./tool-label";

export { displayName } from "./tool-label";

/**
 * 溢出测量调度器（模块级共享）：一帧内所有卡片的测量合并成「先读后写」。
 *
 * 为什么不在 effect 里直接测：挂载长历史时同一提交里有几百张卡，每张各自读
 * getBoundingClientRect/clientWidth —— 读与 setState 引发的重渲染交替，会让每次读都
 * 落在「布局已失效」的状态上，浏览器被迫为每张卡重排整个消息流（实测切到 1278 条消息的
 * 会话，单是这些测量就 1400+ 次 getBoundingClientRect / 占该次切换耗时的一半）。
 * 调度器把读取集中到一个 rAF 的读阶段（合并为一次布局），写阶段统一 setState（一次渲染）。
 */
interface MeasureEntry {
	row: HTMLElement;
	text: HTMLElement;
	set: (overflowing: boolean) => void;
}

const measureQueue = new Map<HTMLElement, MeasureEntry>();
/** rAF 停摆（窗口隐藏/遮挡）时的兜底间隔，与 stores/event-conflator.ts 同一约定 */
const MEASURE_FALLBACK_MS = 250;
let measureScheduled = false;
let cancelScheduledMeasure: (() => void) | undefined;

function flushMeasures(): void {
	measureScheduled = false;
	const entries = [...measureQueue.values()];
	measureQueue.clear();
	const results: Array<[MeasureEntry, boolean]> = [];
	// 读阶段：不插入任何写入，后续测量命中同一份布局
	for (const entry of entries) {
		const { row, text } = entry;
		if (!row.isConnected || !text.isConnected) continue;
		const left = text.getBoundingClientRect().left - row.getBoundingClientRect().left;
		results.push([entry, text.scrollWidth > row.clientWidth - left]);
	}
	// 写阶段：一批 setState（React 自动批处理 → 同帧一次渲染）
	for (const [entry, overflowing] of results) entry.set(overflowing);
}

function scheduleMeasure(entry: MeasureEntry): void {
	measureQueue.set(entry.row, entry);
	if (measureScheduled) return;
	measureScheduled = true;
	// rAF 优先（读阶段贴近本帧布局），隐藏态 rAF 停摆时定时器兜底——否则队列会一直卡着不 flush
	let done = false;
	const cancel = () => {
		done = true;
		cancelAnimationFrame(raf);
		clearTimeout(timer);
		measureScheduled = false;
		cancelScheduledMeasure = undefined;
	};
	const run = () => {
		if (done) return;
		cancel();
		flushMeasures();
	};
	const raf = requestAnimationFrame(run);
	const timer = setTimeout(run, MEASURE_FALLBACK_MS);
	cancelScheduledMeasure = cancel;
}

/** 行元素 → 测量项（RO 回调要重测的是「已测量过」的行，队列里可能已清空，故另存持久表） */
const rowEntries = new WeakMap<HTMLElement, MeasureEntry>();

/** 共享 ResizeObserver：行宽/字号变化后重测（原本每张卡一个 RO，长历史下观测器数量随消息数线性增长） */
const rowResizeObserver =
	typeof ResizeObserver === "undefined"
		? null
		: new ResizeObserver((entries) => {
				for (const entry of entries) {
					if (!(entry.target instanceof HTMLElement)) continue;
					const known = rowEntries.get(entry.target);
					if (known) scheduleMeasure(known);
				}
			});

export function summarizeArgs(args: string): string {
	if (!args || args === "{}") return "";
	try {
		const parsed = JSON.parse(args) as Record<string, unknown>;
		const command = parsed.command ?? parsed.cmd;
		if (typeof command === "string") return command;
		const filePath = parsed.filePath ?? parsed.path ?? parsed.file;
		if (typeof filePath === "string") return filePath;
		const url = parsed.url;
		if (typeof url === "string") return url;
	} catch {
		// 流式中的不完整 JSON：按优先级正则抽取字段值（值允许未闭合，随流式增长原地更新）
		for (const key of ["command", "cmd", "filePath", "path", "file", "url"]) {
			const value = args.match(new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)`))?.[1];
			if (value) return value;
		}
	}
	const trimmed = args.slice(0, 120);
	return trimmed.length < args.length ? `${trimmed}…` : trimmed;
}

/** ask_user 折叠摘要：第一题短标签（多题附题数），参数未完整时不显示 */
export function summarizeAskUserArgs(args: string, t: ReturnType<typeof useT>): string {
	try {
		const questions = (JSON.parse(args) as { questions?: Array<{ header?: unknown }> }).questions;
		const header = questions?.[0]?.header;
		if (typeof header !== "string") return "";
		return questions && questions.length > 1
			? t("tool.askUserSummary", { header, count: questions.length })
			: header;
	} catch {
		return "";
	}
}

/** 工具调用行：无边框、默认折叠；折叠态 = 工具名 + 执行对象（单行渐变截断），展开显示完整参数与结果 */
export const ToolCallCard = memo(function ToolCallCard({ tool }: { tool: UIToolCall }) {
	const t = useT();
	const memory = tool.name === "memory_save" || tool.name === "memory_query";
	const sessionId = useContext(SessionViewContext);
	const name = toolCardLabel(tool, t);
	const summary = useMemo(
		() =>
			tool.readAudio
				? audioSummary(tool.readAudio)
				: tool.name === ASK_USER_TOOL_NAME
					? summarizeAskUserArgs(tool.args, t)
					: summarizeArgs(tool.args),
		[tool.args, tool.name, tool.readAudio, t],
	);
	/** 内容是否超过一行（决定渐变 + 箭头是否贴行尾） */
	const [overflowing, setOverflowing] = useState(false);
	const textRef = useRef<HTMLSpanElement>(null);
	const rowRef = useRef<HTMLElement>(null);

	// 挂载时 args 可能为空（流式 toolcall，textRef 未渲染）→ 随 summary 变化重测；
	// overflow:hidden 下 scrollWidth 恒为内容全宽，收缩后重测结果依然正确
	// biome-ignore lint/correctness/useExhaustiveDependencies: summary/name 是重测触发器（参数增长、切换语言时名称宽度变化）
	useEffect(() => {
		const row = rowRef.current;
		const text = textRef.current;
		if (!row || !text) return;
		const entry: MeasureEntry = { row, text, set: setOverflowing };
		rowEntries.set(row, entry);
		rowResizeObserver?.observe(row);
		scheduleMeasure(entry);
		return () => {
			measureQueue.delete(row);
			if (measureQueue.size === 0) cancelScheduledMeasure?.();
			rowEntries.delete(row);
			rowResizeObserver?.unobserve(row);
		};
	}, [summary, name]);

	// 详情中的运行工具名沿用扫光；折叠组状态标题独立使用粒子动画。
	const nameClass = `shrink-0 font-mono text-ui-13 font-semibold text-ink-dim transition-colors group-hover/row:text-ink${
		tool.state === "running" ? " shimmer-sweep" : ""
	}`;
	const summaryClass =
		"relative overflow-hidden whitespace-nowrap font-mono text-ui-12 text-ink-faint transition-colors group-hover/row:text-ink";

	return (
		<DeferredDetails
			className="group/dets drawer-details"
			viewKey={`tool:${tool.key}`}
			summaryRef={rowRef}
			summaryClassName="group/row flex cursor-pointer items-center gap-2 py-0.5 select-none [&::-webkit-details-marker]:hidden"
			summary={
				<>
					<span className={nameClass}>
						{tool.readAudio && <AudioWaveIcon className="mr-1 inline-block align-[-0.18em]" />}
						{name}
					</span>
					{memory && <MemoryReceipt tool={tool} />}
					{tool.name === "show_chart" && (
						<span className="text-ui-12 text-ink-faint">{t(`tool.chart.${tool.state}`)}</span>
					)}
					{summary && tool.name !== "show_chart" && (
						<span
							ref={textRef}
							className={overflowing ? `${summaryClass} min-w-0 flex-1` : `${summaryClass} shrink-0`}
						>
							{tool.readAudio ? (
								<AudioLabel
									label={`${summarizeArgs(tool.args) || tool.readAudio.name}\n${tool.readAudio.mimeType} · ${tool.readAudio.duration.toFixed(2)} s`}
								>
									{summary}
								</AudioLabel>
							) : (
								summary
							)}
							{overflowing && (
								<span className="pointer-events-none absolute inset-y-0 right-0 w-10 bg-gradient-to-l from-canvas to-transparent" />
							)}
						</span>
					)}
					{tool.state === "running" && summary && (
						<span className="shrink-0 font-mono text-ui-12 text-ink-faint transition-colors group-hover/row:text-ink-2">
							…
						</span>
					)}
					<ChevronRightIcon
						size={10}
						className="shrink-0 text-ink-faint opacity-0 transition-[opacity,transform,color] group-hover/row:opacity-100 group-hover/row:text-ink-2 group-open/dets:rotate-90"
					/>
				</>
			}
			bodyClassName="flex flex-col gap-1.5 py-1 pl-4"
		>
			{() =>
				tool.readAudio && sessionId ? (
					<Player
						asset={tool.readAudio.digest}
						target={tool.readAudio.name}
						sessionId={sessionId}
						cwd={null}
					/>
				) : (
					<>
						{tool.args && (
							<pre className="max-h-56 overflow-y-auto font-mono text-ui-12 leading-relaxed break-all whitespace-pre-wrap text-ink-dim select-text">
								<SelectableText text={tool.args} />
							</pre>
						)}
						{memory && <MemoryReceipt tool={tool} details />}
						{tool.output && (!memory || (tool.name === "memory_save" && tool.state === "error")) && (
							<pre className="max-h-56 overflow-y-auto font-mono text-ui-12 leading-relaxed break-all whitespace-pre-wrap text-ink-2 select-text">
								<SelectableText text={tool.output} />
							</pre>
						)}
					</>
				)
			}
		</DeferredDetails>
	);
});

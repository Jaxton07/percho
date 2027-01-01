import {
	type ChatRow,
	createChatRowsProjector,
	deriveTurnChanges,
	deriveTurnTimings,
	type ScheduleRun,
	truncateDetail,
	type UIMessage,
} from "@percho/shared";
import {
	type CSSProperties,
	type MouseEvent,
	type ReactNode,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { useShallow } from "zustand/react/shallow";
import { useI18nStore, useT } from "../../i18n";
import { formatScheduledTime } from "../../lib/scheduled-display";
import { useEdgeFade } from "../../lib/use-edge-fade";
import { Slot } from "../../plugins/Slot";
import { UI_SLOTS } from "../../plugins/slots";
import { useScheduledTasksStore } from "../../stores/scheduled-tasks";
import { isSessionSynchronizing } from "../../stores/session-event-boundary";
import { historyOpenEpoch } from "../../stores/session-history";
import {
	continueOlderHistory,
	isInvalidHistoryCursor,
	loadHistoryThrough,
	loadOlderHistory,
	loadSessionNavigation,
} from "../../stores/session-history-paging";
import { currentNavigationToken, isLatestNavigation } from "../../stores/session-navigation";
import { onConversationSend, sessionReadingPositions } from "../../stores/session-reading-position";
import { reloadSessionHistory, useSessionsStore } from "../../stores/sessions";
import { pushToast } from "../../stores/toasts";
import { selectTranscript, useTranscriptStore } from "../../stores/transcript";
import { useUiPreferencesStore } from "../../stores/ui-preferences";
import { SessionViewContext } from "../ui/DeferredDetails";
import { arrayItemView } from "./array-item-view";
import { ErrorCard } from "./ErrorCard";
import { HistoryImageRootProvider } from "./history-image/history-image-root";
import { thumbnailService } from "./history-image/history-image-service";
import { MessageItem } from "./MessageItem";
import { MessageRail } from "./MessageRail";
import { MetaGroup } from "./MetaGroup";
import { buildRailLayout, type RailNode, railWithLiveReply, turnsInView } from "./message-rail";
import { RetryNote } from "./RetryNote";
import { captureReadingAnchors, estimateReadingAnchor, resolveReadingAnchor } from "./reading-anchor";
import { RowPositions, syncChatRowPositions } from "./row-positions";
import { SelectionToolbar } from "./SelectionToolbar";
import { SessionModelDiagnostic } from "./SessionModelDiagnostic";
import { SubagentRunCard } from "./SubagentRunCard";
import { scrollIntentIsCurrent } from "./scroll-intent";
import { TurnDiffChip } from "./TurnDiffChip";
import { useNativeSelectionRange } from "./use-native-selection-range";
import { restoreRowAnchor, useRowGeometry } from "./use-row-geometry";
import { windowFor, windowsWithSelection } from "./virtual-window";

/** 距底 ≤ 此值视为「在底部」，自动恢复跟随 */
const BOTTOM_THRESHOLD = 48;
/** 行间距：与内容列 gap-6 一致（行测量取 margin box，间距由位置索引统一加） */
const ROW_GAP = 24;
/** 距顶 ≤ 此值且还有更早历史：请求下一页（与旧挂载窗口的触发距离一致） */
const HISTORY_TRIGGER_PX = 1000;
/** 跳转目标落在视口顶下方的距离 */
const JUMP_OFFSET = 12;

function visibleTurns(
	positions: RowPositions,
	nodes: readonly RailNode[],
	viewport: { top: number; height: number },
) {
	const top = Math.max(0, viewport.top);
	// 顶部判定线略过跳转偏移，保证跳转到的轮次位于高亮范围内。
	return turnsInView(
		nodes,
		positions.indexAt(top + JUMP_OFFSET + 4),
		positions.indexAt(top + viewport.height - 1),
	);
}

function ScheduledRunMarker({ run, zone }: { run: ScheduleRun; zone?: string }) {
	const t = useT();
	const language = useI18nStore((s) => s.language);
	const when = formatScheduledTime(run.startedAt ?? run.dueAt, zone ?? "UTC", language);
	return (
		<p data-scheduled-run-id={run.id} className="mb-2 text-center text-ui-12 text-ink-dim">
			{t(`scheduledTasks.${run.trigger}`)} · {when} · {t(`scheduledTasks.${run.status}`)}
		</p>
	);
}

/**
 * 中央消息流：最大宽度 760px 居中。
 * 合并规则：assistant 消息的思考/工具全部并入一个折叠组，正文（text）是边界。
 *
 * 底部跟随：ResizeObserver 监听内容/容器尺寸，跟随中即时贴底；仅「向上滚动」脱离跟随，
 * 主动回到底部或发送恢复跟随；切换会话和重装历史都尊重该会话的阅读位置。
 *
 * 有界渲染（#110）：只渲染视口和附近行，其余用上下占位撑出高度；120 行是常态预算，
 * 超大视口可超过预算。行高按 key 缓存，未测行用估算，位置查询走前缀树。
 * 锚定仍交给浏览器原生滚动锚定（占位不参与选锚，见下），视口上方行的异步定型（Monaco、图片）
 * 与窗口移动都由它补偿；顶部前插及测量失效使用实际偏移补差。
 */
export function MessageList({ scheduledRun }: { scheduledRun?: ScheduleRun } = {}) {
	const t = useT();
	const activeSessionId = useSessionsStore((s) => s.activeSessionId);
	const runs = useScheduledTasksStore((s) => s.snapshot.runs);
	const plans = useScheduledTasksStore((s) => s.snapshot.plans);
	const runMarkers = useMemo(() => {
		const zones = new Map(plans.map((plan) => [plan.id, plan.timeZone]));
		const byEntry = new Map<string, ScheduleRun[]>();
		const byTime = new Map<number, ScheduleRun[]>();
		for (const run of runs) {
			if (run.session?.sessionId !== activeSessionId) continue;
			if (run.entryId) byEntry.set(run.entryId, [...(byEntry.get(run.entryId) ?? []), run]);
			if (run.messageTimestamp !== undefined)
				byTime.set(run.messageTimestamp, [...(byTime.get(run.messageTimestamp) ?? []), run]);
		}
		return {
			zones,
			forMessage: (message: Extract<UIMessage, { kind: "user" }>) => {
				const exact = message.entryId ? byEntry.get(message.entryId) : undefined;
				const approximate = byTime.get(message.timestamp)?.filter((run) => !message.entryId || !run.entryId);
				return [...(exact ?? []), ...(approximate ?? [])];
			},
		};
	}, [activeSessionId, runs, plans]);
	const transcript = useTranscriptStore(
		useShallow((state) => {
			// Full activity belongs to the task panel; history only needs its own display fields.
			const { subagents: _subagents, ...display } = selectTranscript(state, activeSessionId);
			return display;
		}),
	);
	const streaming = transcript.streaming;
	const historyGeneration = transcript.history?.generation ?? transcript.baselineRevision;
	// Session ids are environment-qualified. Epoch also rejects close/reopen of the same id.
	const opening = activeSessionId ? historyOpenEpoch(activeSessionId) : 0;
	const historyRequest = useRef<{ sessionId: string; opening: number; cancelled: boolean } | undefined>(
		undefined,
	);
	const [recoveringHistory, setRecoveringHistory] = useState<{ sessionId: string; opening: number }>();
	const recovering =
		recoveringHistory?.sessionId === activeSessionId && recoveringHistory?.opening === opening;
	const historyLoading = recovering || transcript.historyFetch?.loading;
	const pageError = transcript.historyFetch?.error;
	const historyError = recovering
		? undefined
		: ((isInvalidHistoryCursor(pageError) ? transcript.historyLoadError : undefined) ??
			pageError ??
			transcript.historyLoadError);
	const historyTooLarge = historyError?.includes("HISTORY_PAGE_TOO_LARGE") ?? false;

	const codeFontSize = useUiPreferencesStore((s) => s.codeFontSize);
	const uiFontSize = useUiPreferencesStore((s) => s.uiFontSize);

	const scrollRef = useRef<HTMLDivElement>(null);
	const contentRef = useRef<HTMLDivElement>(null);
	const [historyImageRoot, setHistoryImageRoot] = useState<HTMLElement | null>(null);
	const attachScroller = useCallback((element: HTMLDivElement | null) => {
		scrollRef.current = element;
		setHistoryImageRoot((previous) => (previous === element ? previous : element));
	}, []);
	useEdgeFade(scrollRef, "top");
	const intentRef = useRef<
		| { kind: "following" | "reading"; sequence: number }
		| {
				kind: "jump";
				sequence: number;
				phase: "waiting" | "aligning";
				key?: string;
				tries: number;
				smooth: boolean;
		  }
	>({ kind: "following", sequence: 0 });
	const jumpCleanupRef = useRef<(() => void) | null>(null);
	const afterPageCommit = useRef<(() => void) | null>(null);
	const bottomCleanupRef = useRef<(() => void) | null>(null);
	const followingRef = useRef(true);
	const [following, setFollowing] = useState(true);
	const lastScrollTopRef = useRef(0);
	const lastRemainingRef = useRef(0);
	const scrollInput = useRef(false);
	const needsReadingSnapshot = useRef(false);
	const [restoring, setRestoring] = useState(false);
	const restoreDeferred = useRef(false);
	const requestedRun = useRef<{
		id: string;
		sessionId: string;
		opening: number;
		generation: typeof historyGeneration;
		handled: boolean;
	} | null>(null);
	const supersedeScheduledJump = useCallback(() => {
		if (requestedRun.current?.sessionId === activeSessionId) requestedRun.current.handled = true;
	}, [activeSessionId]);

	const updateFollowing = useCallback((value: boolean) => {
		if (followingRef.current === value) return;
		followingRef.current = value;
		setFollowing(value);
	}, []);

	const cancelIntent = useCallback(
		(kind: "following" | "reading", supersede = true) => {
			if (supersede) supersedeScheduledJump();
			if (supersede && kind === "following" && historyRequest.current)
				historyRequest.current.cancelled = true;
			const previous = intentRef.current;
			intentRef.current = { kind, sequence: previous.sequence + 1 };
			setRestoring(false);
			restoreDeferred.current = false;
			afterPageCommit.current = null;
			jumpCleanupRef.current?.();
			jumpCleanupRef.current = null;
			const wasBottomScrolling = bottomCleanupRef.current !== null;
			bottomCleanupRef.current?.();
			if (previous.kind === "jump" || wasBottomScrolling) {
				const el = scrollRef.current;
				if (el) el.scrollTo({ top: el.scrollTop, behavior: "instant" });
			}
			updateFollowing(kind === "following");
		},
		[supersedeScheduledJump, updateFollowing],
	);

	const pinToBottom = useCallback((behavior: ScrollBehavior = "auto") => {
		const el = scrollRef.current;
		if (!el) return;
		bottomCleanupRef.current?.();
		if (behavior === "smooth") {
			const cleanup = () => {
				clearTimeout(timer);
				el.removeEventListener("scrollend", cleanup);
				if (bottomCleanupRef.current === cleanup) bottomCleanupRef.current = null;
			};
			const timer = setTimeout(cleanup, 900);
			bottomCleanupRef.current = cleanup;
			el.addEventListener("scrollend", cleanup, { once: true });
		}
		el.scrollTo({ top: el.scrollHeight, behavior });
	}, []);

	const followLatest = useCallback(
		(supersede = true) => {
			scrollInput.current = false;
			needsReadingSnapshot.current = false;
			cancelIntent("following", supersede);
			if (activeSessionId) sessionReadingPositions.delete(activeSessionId);
		},
		[activeSessionId, cancelIntent],
	);
	useLayoutEffect(
		() =>
			onConversationSend((sessionId) => {
				if (sessionId !== activeSessionId || scrollRef.current?.closest("[inert]")) return;
				followLatest();
				pinToBottom();
			}),
		[activeSessionId, followLatest, pinToBottom],
	);

	// biome-ignore lint/correctness/useExhaustiveDependencies: activeSessionId 是刻意的重跑触发器
	useEffect(() => {
		thumbnailService().cancelView();
	}, [activeSessionId]);

	const handleSummaryToggle = (e: MouseEvent) => {
		if (!(e.target instanceof Element && e.target.closest("summary"))) return;
		cancelIntent("reading");
		needsReadingSnapshot.current = true;
		rememberReading();
	};

	const turnChanges = useMemo(() => deriveTurnChanges(transcript.messages), [transcript.messages]);
	const turnTimings = useMemo(
		() => deriveTurnTimings(transcript.messages, transcript.runEndedAt),
		[transcript.messages, transcript.runEndedAt],
	);
	const lastTurnId = turnTimings.at(-1)?.turnId;
	const turnBaselineRef = useRef({
		sid: activeSessionId,
		generation: historyGeneration,
		last: lastTurnId,
		entering: null as string | null,
	});
	if (
		turnBaselineRef.current.sid !== activeSessionId ||
		turnBaselineRef.current.generation !== historyGeneration
	) {
		turnBaselineRef.current = {
			sid: activeSessionId,
			generation: historyGeneration,
			last: lastTurnId,
			entering: null,
		};
	} else if (turnBaselineRef.current.last !== lastTurnId) {
		const previous = turnBaselineRef.current.last;
		turnBaselineRef.current.entering =
			previous && turnTimings.some((turn) => turn.turnId === previous) ? (lastTurnId ?? null) : null;
		turnBaselineRef.current.last = lastTurnId;
	}
	const enteringTurn = turnBaselineRef.current.entering;

	// Layout and measurements belong to the installed history, not just the session ID.
	// biome-ignore lint/correctness/useExhaustiveDependencies: historyGeneration deliberately invalidates both caches
	const { projectRows, positions } = useMemo(
		() => ({
			projectRows: createChatRowsProjector(String(activeSessionId)),
			positions: new RowPositions(ROW_GAP),
		}),
		[activeSessionId, historyGeneration],
	);
	const footerOptions = useMemo(
		() => ({ turnChanges, turnTimings, enteringTurn }),
		[turnChanges, turnTimings, enteringTurn],
	);
	const { layout, body } = useMemo(
		() =>
			projectRows(
				{
					messages: transcript.messages,
					streaming,
					agentActive: transcript.agentActive,
					compacting: transcript.compacting,
					runEndedAt: transcript.runEndedAt,
				},
				Date.now(),
				footerOptions,
			),
		[
			projectRows,
			transcript.messages,
			streaming,
			transcript.agentActive,
			transcript.compacting,
			transcript.runEndedAt,
			footerOptions,
		],
	);
	const rows = useMemo(() => (body ? arrayItemView(layout, body.index, body.row) : layout), [layout, body]);
	useMemo(() => syncChatRowPositions(positions, layout), [positions, layout]);

	// —— 窗口 ——
	// 渲染区间由滚动位置算出；测量后高度变化也需要重算（state 只存触发计数，区间每次渲染现算）
	const anchorRef = useRef<{ key: string; top: number; owner: RowPositions } | null>(null);
	const geometryAnchorRef = useRef<{ key: string; owner: RowPositions } | null>(null);
	const [layoutTick, setLayoutTick] = useState(0);
	const viewportRef = useRef({ top: 0, height: 800 });
	const normalWindow = windowFor(
		positions,
		viewportRef.current.top,
		viewportRef.current.height,
		followingRef.current,
	);
	const selectionRange = useNativeSelectionRange(contentRef, positions);
	const anchorIndex =
		anchorRef.current?.owner === positions ? positions.indexOfKey(anchorRef.current.key) : -1;
	const geometryAnchorIndex =
		geometryAnchorRef.current?.owner === positions && intentRef.current.kind !== "jump"
			? positions.indexOfKey(geometryAnchorRef.current.key)
			: -1;
	const start = Math.min(
		normalWindow.start,
		anchorIndex >= 0 ? anchorIndex : normalWindow.start,
		geometryAnchorIndex >= 0 ? geometryAnchorIndex : normalWindow.start,
	);
	const end = Math.max(
		normalWindow.end,
		anchorIndex >= 0 ? anchorIndex + 1 : normalWindow.end,
		geometryAnchorIndex >= 0 ? geometryAnchorIndex + 1 : normalWindow.end,
	);
	const ranges = windowsWithSelection({ start, end }, selectionRange);
	const rendered = ranges.flatMap(({ start: from, end: to }, index) => {
		const previous = ranges[index - 1]?.end ?? 0;
		const height = positions.offsetOf(from) - positions.offsetOf(previous) - ROW_GAP;
		const items: (ChatRow | { kind: "spacer"; height: number; key: string })[] = rows.slice(from, to);
		if (from > previous) items.unshift({ kind: "spacer", height, key: `gap-${from}` });
		return items;
	});
	const last = ranges.at(-1)?.end ?? 0;
	const bottomSpacer =
		last > 0 && last < rows.length ? positions.total() - positions.offsetOf(last) + ROW_GAP : 0;
	const windowRef = useRef({ start, end });
	windowRef.current = normalWindow;
	void layoutTick;

	/** 第 0 行顶在滚动容器内容坐标中的位置（容器顶 → 内容列内边距之下） */
	const rowTop = useCallback(() => {
		const content = contentRef.current;
		return content ? content.offsetTop + Number.parseFloat(getComputedStyle(content).paddingTop) : 0;
	}, []);
	const messagesById = useMemo(
		() => new Map(transcript.messages.map((message) => [message.id, message])),
		[transcript.messages],
	);
	const projection = { rows, positions, messagesById };
	const rememberReading = (estimateIfUnpainted = false) => {
		const scroll = scrollRef.current;
		const content = contentRef.current;
		if (
			!needsReadingSnapshot.current ||
			!scroll ||
			!content ||
			!activeSessionId ||
			intentRef.current.kind !== "reading" ||
			restoreDeferred.current
		)
			return;
		const anchors = captureReadingAnchors(content, scroll, projection);
		if (anchors.length) needsReadingSnapshot.current = false;
		else if (estimateIfUnpainted) {
			const anchor = estimateReadingAnchor(projection, scroll.scrollTop - rowTop());
			if (anchor) anchors.push(anchor);
		}
		if (anchors.length)
			sessionReadingPositions.set(activeSessionId, { anchors, generation: historyGeneration });
	};
	const rememberReadingRef = useRef(rememberReading);
	rememberReadingRef.current = rememberReading;
	const scheduleRef = useRef(0);
	/** 滚动/尺寸变化合并到一帧：读视口 → 必要时触发重渲染（区间变化才 setState） */
	const scheduleLayout = useCallback(() => {
		if (scheduleRef.current) return;
		scheduleRef.current = requestAnimationFrame(() => {
			scheduleRef.current = 0;
			const el = scrollRef.current;
			const content = contentRef.current;
			if (!el || !content) return;
			// 内容列的顶内边距在第 0 行之前：视口坐标换算到行坐标
			viewportRef.current = { top: el.scrollTop - rowTop(), height: el.clientHeight };
			// 跳转对齐期间由 alignJump 自己推进窗口，这里不重算（否则两边互相覆盖）
			if (intentRef.current.kind === "jump" && intentRef.current.phase === "aligning") return;
			const next = windowFor(positions, viewportRef.current.top, el.clientHeight, followingRef.current);
			if (next.start !== windowRef.current.start || next.end !== windowRef.current.end) {
				setLayoutTick((n) => n + 1);
				return;
			}
			rememberReadingRef.current();
			const { nodes, inView } = railKeys.current;
			const turns = visibleTurns(positions, nodes, viewportRef.current);
			if (turns?.from !== inView?.from || turns?.to !== inView?.to) setRailTick((n) => n + 1);
		});
	}, [positions, rowTop]);
	// 取消时必须清零：StrictMode 会卸载再挂载，残留的帧 id 会让 scheduleLayout 永远提前返回
	// biome-ignore lint/correctness/useExhaustiveDependencies: 索引变更时取消旧索引的待执行帧
	useLayoutEffect(
		() => () => {
			cancelAnimationFrame(scheduleRef.current);
			scheduleRef.current = 0;
		},
		[scheduleLayout],
	);

	// Body-only updates keep the observed assistant wrapper; ResizeObserver still measures its growth.
	useRowGeometry(
		contentRef,
		scrollRef,
		positions,
		`${uiFontSize}:${codeFontSize}`,
		layout,
		start,
		end,
		layoutTick,
		following,
		() => {
			setLayoutTick((n) => n + 1);
			scheduleLayout();
		},
		() => {
			if (followingRef.current) pinToBottom();
			scheduleLayout();
		},
		(key) => {
			geometryAnchorRef.current = key ? { key, owner: positions } : null;
		},
		() => intentRef.current.kind === "reading",
		selectionRange ? `${selectionRange.start}:${selectionRange.end}` : undefined,
	);

	// 首次进入/切会话：窗口按「跟随=锁尾」计算；首帧后读真实视口
	// biome-ignore lint/correctness/useExhaustiveDependencies: 会话/代次变化是刻意触发器
	useLayoutEffect(() => {
		scheduleLayout();
	}, [activeSessionId, historyGeneration, scheduleLayout]);

	// —— 历史分页 ——
	const requestOlderHistory = async (retry = false) => {
		const sessionId = activeSessionId;
		const history = transcript.history;
		if (
			!sessionId ||
			!history?.hasOlder ||
			historyLoading ||
			(historyRequest.current?.sessionId === sessionId && historyRequest.current.opening === opening) ||
			(!retry && transcript.historyFetch?.error)
		)
			return;
		if (retry && restoreDeferred.current && !isInvalidHistoryCursor(pageError)) {
			restorePosition();
			return;
		}
		const request = { sessionId, opening, cancelled: false };
		historyRequest.current = request;
		const navigation = currentNavigationToken();
		const isCurrent = () =>
			historyRequest.current === request &&
			!request.cancelled &&
			isLatestNavigation(navigation) &&
			scrollRef.current !== null &&
			historyOpenEpoch(sessionId) === opening &&
			useSessionsStore.getState().activeSessionId === sessionId;
		const current = () => useTranscriptStore.getState().bySession[sessionId];
		updateFollowing(false);
		try {
			if (!isInvalidHistoryCursor(pageError)) await loadOlderHistory(sessionId, captureAnchor, isCurrent);
			const failed = current();
			if (
				!isCurrent() ||
				(isSessionSynchronizing(sessionId) && !failed?.historyLoadError) ||
				intentRef.current.kind === "jump" ||
				failed?.history?.generation !== history.generation ||
				failed.history.cursor !== history.cursor ||
				!isInvalidHistoryCursor(failed.historyFetch?.error)
			)
				return;
			if (intentRef.current.kind === "following")
				intentRef.current = { kind: "reading", sequence: intentRef.current.sequence };
			needsReadingSnapshot.current = true;
			rememberReadingRef.current(true);
			setRecoveringHistory(request);
			const baseline = await reloadSessionHistory(sessionId, false, isCurrent);
			const fresh = baseline?.transcript.history;
			if (fresh?.cursor)
				await continueOlderHistory(
					sessionId,
					{ firstEntryId: history.firstEntryId, pages: failed.olderHistoryPages ?? 0 },
					fresh,
					isCurrent,
				);
		} finally {
			if (historyRequest.current === request) {
				historyRequest.current = undefined;
				setRecoveringHistory(undefined);
			}
		}
	};
	const reloadHistory = (full = false) => {
		if (!activeSessionId) return;
		const sessionId = activeSessionId;
		void reloadSessionHistory(sessionId, full);
	};
	// 前插的行在视口上方：浏览器原生锚定补偿；scrollTop===0 时 Chromium 不调整，这里按首个可见行补差
	const captureAnchor = () => {
		if (
			followingRef.current ||
			intentRef.current.kind === "jump" ||
			useSessionsStore.getState().activeSessionId !== activeSessionId
		)
			return;
		const el = scrollRef.current;
		const content = contentRef.current;
		if (!el || !content) return;
		const box = el.getBoundingClientRect();
		for (const wrapper of content.querySelectorAll<HTMLElement>(":scope > [data-chat-row-key]")) {
			const rect = wrapper.firstElementChild?.getBoundingClientRect();
			if (rect && rect.height > 0 && rect.bottom > box.top) {
				anchorRef.current = {
					key: wrapper.dataset.chatRowKey ?? "",
					top: rect.top - box.top,
					owner: positions,
				};
				return;
			}
		}
	};
	// biome-ignore lint/correctness/useExhaustiveDependencies: 首行变化（前插）才需要补差
	useLayoutEffect(() => {
		if (anchorRef.current?.owner === positions)
			restoreRowAnchor(contentRef.current, scrollRef.current, anchorRef.current);
		anchorRef.current = null;
		scheduleLayout();
	}, [rows[0]?.key, historyGeneration]);

	const handleScroll = () => {
		const el = scrollRef.current;
		if (!el) return;
		const remaining = el.scrollHeight - el.scrollTop - el.clientHeight;
		const atBottom = remaining <= BOTTOM_THRESHOLD;
		// 用户向上滚 = scrollTop 变小且距底变大。视口上方变矮时原生锚定也会减小 scrollTop，但距底不变；
		// 内容变矮夹位会落到底。两个量都在本次事件里读，不依赖可能过期的旧高度。
		const upward = el.scrollTop < lastScrollTopRef.current && remaining > lastRemainingRef.current + 1;
		// 跳转进行中（含按需加载历史的等待期）：不能因为「此刻还在底部」重新打开跟随，
		// 否则 ResizeObserver 会把前插的历史里的跳转拉回底部（实测重型会话点未加载节点不动）
		if (intentRef.current.kind !== "jump" && geometryAnchorRef.current?.owner !== positions) {
			const previousExtent = lastScrollTopRef.current + lastRemainingRef.current;
			if (
				atBottom &&
				scrollInput.current &&
				el.scrollTop > lastScrollTopRef.current &&
				Math.abs(el.scrollTop + remaining - previousExtent) <= 1
			) {
				followLatest();
			} else if (upward && !restoreDeferred.current) {
				updateFollowing(false);
				intentRef.current = { kind: "reading", sequence: intentRef.current.sequence };
			}
		}
		if (
			scrollInput.current &&
			el.scrollTop !== lastScrollTopRef.current &&
			intentRef.current.kind === "reading"
		) {
			supersedeScheduledJump();
			needsReadingSnapshot.current = true;
			intentRef.current.sequence++;
		}
		lastScrollTopRef.current = el.scrollTop;
		lastRemainingRef.current = remaining;
		rememberReading(true);
		scheduleLayout();
		// 触顶 = 真实滚动位置离「已加载第 0 行」很近。第 0 行的位置 = 内容列顶 + 0，不受窗口影响；
		// 不用「窗口 start===0」，它在下一帧才更新，连续滚轮时一直是旧值（实测停在 scrollTop 0 却不翻页）
		if (upward && el.scrollTop - rowTop() < HISTORY_TRIGGER_PX && intentRef.current.kind !== "jump") {
			if (el.scrollTop === 0) captureAnchor();
			void requestOlderHistory();
		}
	};

	// —— Minimap ——
	const [navigationEntries, setNavigationEntries] = useState<Parameters<typeof buildRailLayout>[1]>(null);
	// biome-ignore lint/correctness/useExhaustiveDependencies: the lightweight turn index is scoped to the installed history
	const readNavigation = useMemo(() => {
		let read: ReturnType<typeof loadSessionNavigation> | undefined;
		return () => {
			if (!activeSessionId) return Promise.resolve(null);
			read ??= loadSessionNavigation(activeSessionId);
			return read;
		};
	}, [activeSessionId, opening, historyGeneration]);
	useEffect(() => {
		setNavigationEntries(null);
		if (!activeSessionId || !transcript.history?.hasOlder) return;
		let live = true;
		void readNavigation().then((result) => {
			if (live) setNavigationEntries(result?.entries ?? null);
		});
		return () => {
			live = false;
		};
	}, [activeSessionId, readNavigation, transcript.history?.hasOlder]);
	const rail = useMemo(() => buildRailLayout(layout, navigationEntries), [layout, navigationEntries]);
	const nodes = useMemo(() => railWithLiveReply(rail, body), [rail, body]);
	const [railTick, setRailTick] = useState(0);
	void railTick;
	const turns = visibleTurns(positions, nodes, viewportRef.current);
	const inViewFrom = turns?.from ?? -1;
	const inViewTo = turns?.to ?? -1;
	const inView = useMemo(
		() => (inViewFrom < 0 ? null : { from: inViewFrom, to: inViewTo }),
		[inViewFrom, inViewTo],
	);

	const positionContent = (
		behavior: ScrollBehavior,
		restore: boolean,
		resolve: (request: {
			start: (key: string, offset: number) => void;
			finish: () => void;
			isCurrent: () => boolean;
		}) => void,
		onAligned?: () => void,
	) => {
		if (!activeSessionId) return;
		scrollInput.current = false;
		cancelIntent("reading", false);
		if (restore) setRestoring(true);
		const intent = {
			kind: "jump" as const,
			sequence: intentRef.current.sequence + 1,
			phase: "waiting" as "waiting" | "aligning",
			key: undefined as string | undefined,
			tries: 0,
			smooth: behavior === "smooth" && !window.matchMedia("(prefers-reduced-motion: reduce)").matches,
		};
		intentRef.current = intent;
		const sid = activeSessionId;
		// This predicate is also the integration point for the cancellable pager (ticket 05).
		const isCurrent = scrollIntentIsCurrent(
			{ sessionId: sid, openEpoch: opening, historyGeneration, sequence: intent.sequence },
			() => {
				const current = useTranscriptStore.getState().bySession[sid];
				return {
					sessionId: useSessionsStore.getState().activeSessionId,
					openEpoch: historyOpenEpoch(sid),
					historyGeneration: current?.history?.generation ?? current?.baselineRevision,
					sequence: intentRef.current.sequence,
				};
			},
		);
		let frame = 0;
		let offset = JUMP_OFFSET;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let listening: HTMLElement | null = null;
		const cleanup = () => {
			cancelAnimationFrame(frame);
			if (timer !== undefined) clearTimeout(timer);
			listening?.removeEventListener("scrollend", realign);
			listening = null;
		};
		const finish = () => {
			if (!isCurrent()) return;
			cleanup();
			jumpCleanupRef.current = null;
			intentRef.current = { kind: "reading", sequence: intent.sequence };
			setRestoring(false);
			scheduleLayout();
		};
		const queue = () => {
			if (isCurrent()) frame = requestAnimationFrame(align);
		};
		const realign = () => {
			cleanup();
			queue();
		};
		const align = () => {
			if (!isCurrent() || !intent.key) return;
			const el = scrollRef.current;
			const content = contentRef.current;
			if (!el || !content) return finish();
			const index = positions.indexOfKey(intent.key);
			if (index < 0) return finish();
			const target = content.querySelector(
				`:scope > [data-chat-row-key="${CSS.escape(intent.key)}"]`,
			)?.firstElementChild;
			if (target) {
				const box = target.getBoundingClientRect();
				const top = restore ? Math.min(el.clientHeight - 1, Math.max(offset, 1 - box.height)) : offset;
				const delta = box.top - el.getBoundingClientRect().top - top;
				if (intent.smooth && Math.abs(delta) > 1) {
					intent.smooth = false;
					el.scrollTo({ top: el.scrollTop + delta, behavior: "smooth" });
					listening = el;
					el.addEventListener("scrollend", realign, { once: true });
					timer = setTimeout(realign, 900);
					return;
				}
				if (Math.abs(delta) > 1) el.scrollTop += delta;
				intent.tries++;
				if (Math.abs(delta) <= 1 || intent.tries >= 4) {
					needsReadingSnapshot.current = true;
					finish();
					onAligned?.();
					rememberReadingRef.current();
					return;
				}
			} else {
				el.scrollTop = rowTop() + positions.offsetOf(index) - offset;
				intent.smooth = false;
				if (++intent.tries >= 8) return finish();
			}
			viewportRef.current = { top: el.scrollTop - rowTop(), height: el.clientHeight };
			setLayoutTick((n) => n + 1);
			queue();
		};
		jumpCleanupRef.current = cleanup;
		resolve({
			start: (key, top) => {
				if (!isCurrent()) return;
				intent.phase = "aligning";
				intent.key = key;
				offset = top;
				queue();
			},
			finish,
			isCurrent,
		});
	};

	const committedReading = useRef({ projection, messages: transcript.messages });
	const jumpToNode = (
		node: RailNode,
		behavior: ScrollBehavior = "instant",
		scheduled?: { onMissing: () => void; onAligned: () => void },
	) => {
		const sid = activeSessionId;
		if (!sid) return;
		if (historyRequest.current) historyRequest.current.cancelled = true;
		if (!scheduled) supersedeScheduledJump();
		positionContent(
			node.index >= 0 ? behavior : "instant",
			false,
			({ start, finish, isCurrent }) => {
				if (node.index >= 0) {
					const key = rows[node.index]?.key;
					if (key) start(key, JUMP_OFFSET);
					else finish();
					return;
				}
				if (!node.entryId) return finish();
				const entryId = node.entryId;
				const missing = () => {
					if (!isCurrent()) return;
					finish();
					scheduled?.onMissing();
				};
				void loadHistoryThrough(sid, entryId, undefined, isCurrent).then((ok) => {
					if (!isCurrent()) return;
					const messages = useTranscriptStore.getState().bySession[sid]?.messages;
					const row =
						ok && messages?.find((message) => message.kind === "user" && message.entryId === entryId);
					if (!row) return missing();
					const alignPagedRow = () => start(row.id, JUMP_OFFSET);
					if (committedReading.current.messages === messages) alignPagedRow();
					else afterPageCommit.current = alignPagedRow;
				}, missing);
			},
			scheduled?.onAligned,
		);
	};

	useLayoutEffect(() => {
		committedReading.current = {
			projection: { rows, positions, messagesById },
			messages: transcript.messages,
		};
		const pending = afterPageCommit.current;
		afterPageCommit.current = null;
		pending?.();
	}, [rows, positions, messagesById, transcript.messages]);
	const restorePosition = () => {
		const sid = activeSessionId;
		const position = sid ? sessionReadingPositions.get(sid) : undefined;
		if (!sid || !position) {
			followLatest(false);
			pinToBottom();
			return;
		}
		if (historyGeneration === undefined && !transcript.messages.length) {
			cancelIntent("reading", false);
			restoreDeferred.current = true;
			return; // Reopening an unloaded session: the provisional empty view is not a baseline.
		}
		positionContent("instant", true, ({ start, finish, isCurrent }) => {
			const resolve = (includeFallback: boolean) => {
				for (const anchor of includeFallback ? position.anchors : position.anchors.slice(0, 1)) {
					const key = resolveReadingAnchor(
						anchor,
						committedReading.current.projection,
						position.generation === historyGeneration,
					);
					if (key) {
						start(key, anchor.top);
						return true;
					}
				}
				return false;
			};
			if (resolve(false)) return;
			const target = position.anchors.find((anchor) => anchor.turn || anchor.entryId);
			const settle = (unavailable = false) => {
				if (!isCurrent()) return;
				const current = useTranscriptStore.getState().bySession[sid];
				restoreDeferred.current =
					unavailable || isSessionSynchronizing(sid) || Boolean(current?.historyLoadError);
				if (resolve(true)) return;
				finish();
				if (!restoreDeferred.current) {
					followLatest(false);
					pinToBottom();
				}
			};
			if (!target || !transcript.history?.hasOlder) return settle();
			const readTarget = async () => {
				const turn = target.turn;
				if (!turn)
					return Boolean(
						target.entryId && (await loadHistoryThrough(sid, target.entryId, undefined, isCurrent)),
					);
				// A whole turn is the unit of paging. If the branch has lost that turn, do not scan the transcript.
				const navigation = await readNavigation();
				if (!isCurrent()) return false;
				const matches = navigation?.entries.filter((entry) =>
					turn.entryId ? entry.entryId === turn.entryId : entry.timestamp === turn.timestamp,
				);
				if (matches && matches.length !== 1) return false;
				return loadHistoryThrough(
					sid,
					matches?.[0]?.entryId ??
						turn.entryId ??
						((message) => message.kind === "user" && message.timestamp === turn.timestamp),
					undefined,
					isCurrent,
				);
			};
			void readTarget().then(
				(found) => {
					if (!isCurrent()) return;
					const current = useTranscriptStore.getState().bySession[sid];
					const complete = () => settle(!found && Boolean(current?.historyFetch?.error));
					// A completed read can precede the React commit of its rows.
					if (committedReading.current.messages === current?.messages) complete();
					else afterPageCommit.current = complete;
				},
				() => settle(true),
			);
		});
	};
	const restorePositionRef = useRef(restorePosition);
	restorePositionRef.current = restorePosition;
	// biome-ignore lint/correctness/useExhaustiveDependencies: restore only when the view identity changes, not on incremental output
	useLayoutEffect(() => {
		scrollInput.current = false;
		needsReadingSnapshot.current = false;
		restorePositionRef.current();
		return () => {
			afterPageCommit.current = null;
			jumpCleanupRef.current?.();
			jumpCleanupRef.current = null;
			bottomCleanupRef.current?.();
			intentRef.current = { kind: "reading", sequence: intentRef.current.sequence + 1 };
		};
	}, [activeSessionId, opening, historyGeneration]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: a scroll can reach rows that were not yet mounted
	useLayoutEffect(() => {
		rememberReadingRef.current();
	}, [start, end, rows]);

	const jumpNow = useRef(jumpToNode);
	jumpNow.current = jumpToNode;
	const targetEntry = scheduledRun?.entryId;
	const targetTime = scheduledRun?.messageTimestamp;
	const targetRun = scheduledRun?.id;
	const canPage = Boolean(transcript.history);
	const targetRow = useMemo(() => {
		if (!targetEntry && targetTime === undefined) return -1;
		let byTime = -1;
		for (const [index, row] of layout.entries()) {
			if (row.kind !== "message" || row.message.kind !== "user") continue;
			if (targetEntry && row.message.entryId === targetEntry) return index;
			if (
				targetTime !== undefined &&
				row.message.timestamp === targetTime &&
				(!targetEntry || !row.message.entryId)
			) {
				if (byTime >= 0) byTime = -2;
				else if (byTime === -1) byTime = index;
			}
		}
		return byTime;
	}, [layout, targetEntry, targetTime]);
	useEffect(() => {
		if (!activeSessionId || !targetRun) {
			requestedRun.current = null;
			return;
		}
		if (targetRow < 0 && ((!targetEntry && targetTime === undefined) || !canPage)) return;
		const previous = requestedRun.current;
		if (
			previous?.id === targetRun &&
			previous.sessionId === activeSessionId &&
			(previous.handled || (previous.opening === opening && previous.generation === historyGeneration))
		)
			return;
		const intent = {
			id: targetRun,
			sessionId: activeSessionId,
			opening,
			generation: historyGeneration,
			handled: false,
		};
		requestedRun.current = intent;
		const handled = () => {
			if (requestedRun.current === intent) intent.handled = true;
		};
		const missing = () => {
			if (requestedRun.current !== intent || isSessionSynchronizing(activeSessionId)) return;
			handled();
			pushToast("warning", "scheduledTasks.noTurn");
		};
		// A replacement baseline cancels the old jump without consuming the user's scheduled target.
		const jump = (index: number, entryId?: string) => {
			jumpNow.current({ key: targetRun, excerpt: "", index, entryId }, "instant", {
				onMissing: missing,
				onAligned: handled,
			});
		};
		if (targetRow >= 0 || targetEntry) {
			jump(targetRow, targetEntry);
			return;
		}
		let current = true;
		const sequence = intentRef.current.sequence;
		void readNavigation().then((navigation) => {
			if (!current || requestedRun.current !== intent || intent.handled) return;
			if (intentRef.current.sequence !== sequence) return;
			const matches = navigation?.entries.filter((entry) => entry.timestamp === targetTime) ?? [];
			const [match, duplicate] = matches;
			if (match && !duplicate) jump(-1, match.entryId);
			else missing();
		});
		return () => {
			current = false;
			if (requestedRun.current === intent && !intent.handled) requestedRun.current = null;
		};
	}, [
		activeSessionId,
		targetRun,
		targetEntry,
		targetTime,
		targetRow,
		canPage,
		opening,
		historyGeneration,
		readNavigation,
	]);

	// Alt+↑/↓：跳到上一/下一条用户消息（参考 pi-gna 的 ⌥↑/⌥↓）。以视口内首轮为基准：
	// 向下 = 下一轮；向上 = 当前轮开头（已在开头则上一轮）。输入框有内容时让给输入框。
	useEffect(() => {
		const onReadingKey = (event: KeyboardEvent) => {
			if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
			if (scrollRef.current?.closest("[inert]")) return;
			if (!["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(event.key)) return;
			const target = event.target;
			if (
				target instanceof HTMLElement &&
				(target.isContentEditable || target.closest("input, textarea, select, button"))
			)
				return;
			if (target === document.body || (target instanceof Node && scrollRef.current?.contains(target))) {
				if (event.key === "End") {
					event.preventDefault();
					followLatest();
					pinToBottom();
				} else {
					scrollInput.current = true;
					cancelIntent("reading");
				}
			}
		};
		document.addEventListener("keydown", onReadingKey);
		return () => document.removeEventListener("keydown", onReadingKey);
	}, [cancelIntent, followLatest, pinToBottom]);

	const railKeys = useRef({ nodes, inView, jump: jumpToNode });
	railKeys.current = { nodes, inView, jump: jumpToNode };
	useEffect(() => {
		const onKey = (event: KeyboardEvent) => {
			if (event.defaultPrevented || !event.altKey || event.shiftKey || event.ctrlKey || event.metaKey) return;
			if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
			if (scrollRef.current?.closest("[inert]")) return;
			const target = event.target;
			if (target instanceof HTMLElement && target.isContentEditable && target.textContent) return;
			if ((target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement) && target.value)
				return;
			const { nodes: list, inView: view, jump } = railKeys.current;
			if (list.length === 0) return;
			const current = view?.from ?? list.length - 1;
			let next = current;
			if (event.key === "ArrowDown") next = current + 1;
			else {
				const scroller = scrollRef.current;
				const start = list[current];
				const key = start && start.index >= 0 ? layout[start.index]?.key : undefined;
				const node = key
					? contentRef.current?.querySelector(`:scope > [data-chat-row-key="${CSS.escape(key)}"]`)
							?.firstElementChild
					: undefined;
				const offset =
					node && scroller
						? node.getBoundingClientRect().top - scroller.getBoundingClientRect().top - JUMP_OFFSET
						: start && scroller
							? positions.offsetOf(start.index) + rowTop() - scroller.scrollTop - JUMP_OFFSET
							: 0;
				// 已经在本轮开头（误差 24px 内，同 pi-gna AT_TOP）就去上一轮
				next = offset < -24 ? current : current - 1;
			}
			const target2 = list[next];
			if (!target2) return;
			event.preventDefault();
			jump(target2, "smooth");
		};
		document.addEventListener("keydown", onKey);
		return () => document.removeEventListener("keydown", onKey);
	}, [positions, rowTop, layout]);

	const renderRow = (row: ChatRow): ReactNode => {
		if (row.kind === "turnDiff") {
			return (
				<div className={row.running || row.afterMetaGroup ? undefined : "-mt-4"}>
					<TurnDiffChip
						changes={row.changes}
						timing={row.timing}
						running={row.running}
						entering={row.entering}
					/>
				</div>
			);
		}
		if (row.kind === "metaGroup") {
			return (
				<MetaGroup
					viewKey={row.key}
					items={row.items}
					working={row.working}
					endImmediately={row.endImmediately}
					subagentCount={row.subagentCount}
					activeSubagent={row.activeSubagent}
				/>
			);
		}
		if (row.kind === "streamingSubagents") {
			return <Slot name={UI_SLOTS.SubagentCard} props={{ runs: row.runs }} fallback={SubagentRunCard} />;
		}
		const message = (
			<MessageItem
				message={row.message}
				metaInGroup={row.metaInGroup}
				showActions={row.showActions}
				streaming={row.streaming}
				sessionId={activeSessionId}
			/>
		);
		const markers = row.message.kind === "user" ? runMarkers.forMessage(row.message) : [];
		if (!markers.length) return message;
		return (
			<div>
				{markers.map((run) => (
					<ScheduledRunMarker key={run.id} run={run} zone={runMarkers.zones.get(run.planId)} />
				))}
				{message}
			</div>
		);
	};

	return (
		<SessionViewContext.Provider value={activeSessionId}>
			<div className="relative flex h-full flex-col">
				<SessionModelDiagnostic sessionId={activeSessionId} />
				<div
					ref={attachScroller}
					onScroll={handleScroll}
					onScrollEnd={() => {
						scrollInput.current = false;
					}}
					onWheel={(event) => {
						const el = scrollRef.current;
						if (event.deltaY !== 0) scrollInput.current = true;
						const nearBottom = el && el.scrollHeight - el.scrollTop - el.clientHeight <= BOTTOM_THRESHOLD;
						if (
							event.deltaY > 0 &&
							nearBottom &&
							intentRef.current.kind === "reading" &&
							!restoreDeferred.current
						) {
							followLatest();
							pinToBottom();
							return;
						}
						if (
							event.deltaY !== 0 &&
							(intentRef.current.kind === "jump" ||
								event.deltaY < 0 ||
								restoreDeferred.current ||
								!nearBottom)
						)
							cancelIntent("reading");
						if (event.deltaY >= 0) return;
						// 已在顶部时向上滚不会产生 scroll 事件（scrollTop 已是 0），分页只能从这里触发（与基线一致）
						if (el && el.scrollTop - rowTop() < HISTORY_TRIGGER_PX && intentRef.current.kind !== "jump") {
							if (el.scrollTop === 0) captureAnchor();
							void requestOlderHistory();
						}
					}}
					onTouchMove={() => {
						scrollInput.current = true;
						if (intentRef.current.kind === "jump" || restoreDeferred.current) cancelIntent("reading");
					}}
					onPointerDown={(event) => {
						if (event.target !== event.currentTarget) return;
						scrollInput.current = true;
						if (intentRef.current.kind === "jump" || restoreDeferred.current) cancelIntent("reading");
					}}
					onClickCapture={handleSummaryToggle}
					style={{ "--edge-fade-size": "28px" } as CSSProperties}
					className="edge-fade chat-scrollbar relative z-10 min-h-0 flex-1 overflow-x-hidden overflow-y-auto [overflow-anchor:auto] [scrollbar-gutter:stable]"
				>
					{(transcript.history?.hasOlder ||
						transcript.historyFetch?.error ||
						transcript.historyLoadError) && (
						<div
							className="mx-auto max-w-[760px] px-6 pt-4 text-center text-ui-12 text-ink-dim"
							data-history-paging
						>
							{transcript.history?.hasOlder && (
								<button
									type="button"
									className="hover:text-ink"
									disabled={historyLoading}
									onClick={() => void requestOlderHistory(true)}
								>
									{historyLoading ? t("message.historyLoading") : t("message.historyLoadEarlier")}
								</button>
							)}
							{historyError && (
								<div className="text-left">
									<ErrorCard
										title={t(historyTooLarge ? "message.historyTooLarge" : "message.historyLoadFailed")}
										severity={historyTooLarge ? "warning" : "error"}
										detail={truncateDetail(historyError)}
										hint={historyTooLarge ? t("message.historyTooLargeHint") : undefined}
										actions={
											<>
												<button type="button" className="error-note-act" onClick={() => reloadHistory()}>
													{t("message.historyReload")}
												</button>
												{historyTooLarge && (
													<button
														type="button"
														className="error-note-act"
														onClick={() => reloadHistory(true)}
													>
														{t("message.historyLoadFull")}
													</button>
												)}
											</>
										}
									/>
								</div>
							)}
						</div>
					)}
					{/* data-chat-column：对话区列的几何锚点（「返回父会话」入口与 Minimap 靠它定位） */}
					<div
						ref={contentRef}
						data-chat-column
						style={restoring ? { visibility: "hidden" } : undefined}
						className="mx-auto flex max-w-[760px] flex-col gap-6 px-6 pt-8 pb-16"
					>
						<HistoryImageRootProvider root={historyImageRoot}>
							{/* 占位不参与原生滚动锚定选锚，锚点只会是真实行（否则窗口移动时锚定会钉在占位上失效） */}
							{rendered.map((row) =>
								row.kind === "spacer" ? (
									<div
										key={row.key}
										aria-hidden="true"
										data-chat-spacer
										className="[overflow-anchor:none]"
										style={{ height: row.height, flexShrink: 0 }}
									/>
								) : (
									<div key={`${activeSessionId}:${row.key}`} data-chat-row-key={row.key} className="contents">
										{renderRow(row)}
									</div>
								),
							)}
							{bottomSpacer > 0 && (
								<div
									aria-hidden="true"
									data-chat-spacer
									className="[overflow-anchor:none]"
									style={{ height: bottomSpacer - ROW_GAP, flexShrink: 0 }}
								/>
							)}
							{transcript.retrying && <RetryNote info={transcript.retrying} />}
							{transcript.summarizationRetry && <RetryNote info={transcript.summarizationRetry} summary />}
						</HistoryImageRootProvider>
					</div>
				</div>
				{/* 按会话重建：焦点/悬停等状态不能带到下一个会话 */}
				<MessageRail
					key={activeSessionId ?? "none"}
					nodes={nodes}
					inView={inView}
					onJump={jumpToNode}
					inset={0}
					columnRef={contentRef}
				/>
				<SelectionToolbar containerRef={scrollRef} />
				{!following && (
					<button
						type="button"
						onClick={() => {
							followLatest();
							pinToBottom(window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth");
						}}
						className="absolute bottom-4 left-1/2 z-10 flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-border bg-surface/95 px-3 py-1.5 text-ui-12 leading-[calc(1_/_0.75)] text-ink-2 shadow-pop backdrop-blur transition-colors hover:bg-hover"
						aria-label={t("message.scrollToBottom")}
					>
						<svg
							width="13"
							height="13"
							viewBox="0 0 24 24"
							fill="none"
							stroke="currentColor"
							strokeWidth="2"
							strokeLinecap="round"
							strokeLinejoin="round"
							aria-hidden="true"
						>
							<path d="M12 5v14" />
							<path d="m19 12-7 7-7-7" />
						</svg>
						{t("message.scrollToBottom")}
					</button>
				)}
			</div>
		</SessionViewContext.Provider>
	);
}

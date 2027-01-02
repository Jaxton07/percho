import type {
	ComposerDocument,
	ExtensionDialogRequest,
	ImageInput,
	SessionCloseIntent,
	SessionEvent,
	PermissionRequest as SharedPermissionRequest,
	TodoItem,
} from "@percho/shared";
import {
	type ActivityEntry,
	appendOptimisticUserMessage,
	emptyTranscript,
	reduceEvent,
	removeOptimisticUserMessage,
	removeSteeringUserMessage,
	type SessionPhase,
	type SessionTranscriptState,
	type StreamingState,
	type SubagentRunUi,
	syncSteeringUserMessages,
	type UIMessage,
	type UIToolCall,
} from "@percho/shared";
import { create } from "zustand";
import { sessionDetailKeys } from "../lib/session-view-keys";
import { useSessionViewStore } from "./session-view";

export type { ActivityEntry, SessionPhase, StreamingState, SubagentRunUi, UIMessage, UIToolCall };

/** 跨进程完整请求（含 kind/suggestDir）；App 订阅转发时缺省字段补齐 */
export type PermissionRequest = SharedPermissionRequest;

export interface SessionEntry extends SessionTranscriptState {
	/** 目标状态可能先于当前运行结束变更，记录这一轮是否在执行目标。 */
	goalRun?: boolean;
	/** 仅首发持有；运行事件和新基线接管后，旧拒绝不能回写。 */
	sendReservation?: symbol;
	/** 同SID的全量/分页基线replace也必须重置视图窗口。 */
	baselineRevision?: number;
	/** Only an installed execution-side snapshot can settle an uncertain remote operation. */
	baselineToken?: number;
	/** 待确认的重试，仅用于 IPC 拒绝时安全恢复原卡。 */
	retryReservation?: { card: UIMessage; index: number };
	/** 最近一次基线读取失败；成功安装后清除。 */
	historyLoadError?: string;
	/** 本地历史页请求状态，不属于服务端活动态。 */
	historyFetch?: { generation: string; cursor: string; loading: boolean; error?: string };
	/** 已在当前基线之前安装的页数，供分页恢复限制读取深度。 */
	olderHistoryPages?: number;
	pendingPermissions: PermissionRequest[];
	/** 扩展对话框待应答队列（InteractionDock 渲染队首；D6 仲裁时权限优先于对话框） */
	pendingDialogs: ExtensionDialogRequest[];
}

const EMPTY_ENTRY: SessionEntry = { ...emptyTranscript(), pendingPermissions: [], pendingDialogs: [] };

/** 基线仍包含同一失败时保留本地预留；真实运行中的基线则以服务端为准。 */
export function preserveErrorRetry(previous: SessionEntry | undefined, baseline: SessionEntry): SessionEntry {
	const reservation = previous?.retryReservation;
	if (!reservation || baseline.agentActive || baseline.streaming || baseline.phase === "streaming")
		return baseline;
	const target = reservation.card.kind === "error" ? reservation.card.error.retryTarget : undefined;
	if (!target) return baseline;
	const index = baseline.messages.findIndex((message) => {
		const ref = message.kind === "error" ? message.error.retryTarget : undefined;
		return ref?.timestamp === target.timestamp && ref.entryId === target.entryId;
	});
	if (index < 0) return baseline;
	return {
		...baseline,
		messages: baseline.messages.filter((_, i) => i !== index),
		agentActive: true,
		retryReservation: { ...reservation, index },
	};
}

export function setSessionHistoryLoadError(sessionId: string, error: unknown): void {
	useTranscriptStore.setState((state) => ({
		bySession: {
			...state.bySession,
			[sessionId]: {
				...(state.bySession[sessionId] ?? EMPTY_ENTRY),
				historyLoadError: error instanceof Error ? error.message : String(error),
			},
		},
	}));
}

/** 空 todo 列表稳定引用（面板 selector 缺省用，禁内联新数组） */
export const EMPTY_TODOS: TodoItem[] = [];

interface TranscriptStore {
	bySession: Record<string, SessionEntry>;
	/** 自动卸载后只保留未读会话 ID，不能用空 transcript 占位（会阻止历史按需加载）。 */
	unloadedCompletions: ReadonlySet<string>;
	/** isActiveViewing：事件到达时该会话是否正被查看（活跃 tab 且 chat 视图），由调用方判定避免依赖 sessions store */
	applyEvent: (sessionId: string, event: SessionEvent, opts?: { isActiveViewing?: boolean }) => void;
	reserveSend: (sessionId: string) => (() => void) | undefined;
	beginErrorRetry: (sessionId: string, card: UIMessage) => void;
	rollbackErrorRetry: (sessionId: string, card: UIMessage) => void;
	/** 发送瞬间插入乐观用户气泡（返回本地 id，供发送失败时撤回；详见 shared/transcript/pending-user.ts） */
	appendOptimisticUser: (
		sessionId: string,
		input: { text: string; images: ImageInput[]; document?: ComposerDocument },
	) => string;
	/** 发送失败撤回乐观气泡（已认领的不动） */
	removeOptimisticUser: (sessionId: string, id: string) => void;
	/** 撤回引导：移除对应的“引导中”气泡 */
	removeSteeringUser: (sessionId: string, itemId: string) => void;
	/** 清除完成未读标记（切到该会话/回到 chat 视图时调用） */
	markCompletionSeen: (sessionId: string) => void;
	addPermission: (sessionId: string, req: PermissionRequest) => void;
	resolvePermission: (sessionId: string, requestId: string) => void;
	/** 扩展对话框入队/结算（结算幂等 filter，IPC 应答与 resolved 事件双路径都安全） */
	addExtensionDialog: (sessionId: string, req: ExtensionDialogRequest) => void;
	resolveExtensionDialog: (sessionId: string, requestId: string) => void;
	resetSession: (sessionId: string, intent?: SessionCloseIntent) => void;
	/** 打开历史会话时回放已有消息（不触发 reducer 事件流） */
	loadHistory: (sessionId: string, messages: UIMessage[]) => void;
	/** 打开会话时从 backend 恢复任务列表（compaction 后 UI 面板数据源；仅写 todos，不动消息） */
	loadTodos: (sessionId: string, todos: TodoItem[]) => void;
}

export function withoutCompletion(ids: ReadonlySet<string>, id: string) {
	if (!ids.has(id)) return ids;
	const next = new Set(ids);
	next.delete(id);
	return next;
}

export const useTranscriptStore = create<TranscriptStore>((set) => ({
	bySession: {},
	unloadedCompletions: new Set(),
	applyEvent: (sessionId, event, opts) => {
		useSessionViewStore.getState().ensure(sessionId);
		set((state) => {
			const current = state.bySession[sessionId];
			const prev = current ?? emptyTranscript();
			const next = reduceEvent(prev, event);
			// 目标以内的轮次不是完成；其未读只在目标真正达成时产生。
			const wasGoalActive = prev.goal?.status === "active";
			const goalActive = next.goal?.status === "active";
			const goalRun = Boolean(current?.goalRun || wasGoalActive || goalActive);
			const goalCompleted =
				event.type === "goal_update" &&
				event.goal?.status === "completed" &&
				(prev.goal?.id !== event.goal.id || prev.goal.status !== "completed");
			let unseenCompletion = prev.unseenCompletion || state.unloadedCompletions.has(sessionId);
			if (goalCompleted) unseenCompletion = !opts?.isActiveViewing;
			else if ((!prev.agentActive && next.agentActive) || (!wasGoalActive && goalActive))
				unseenCompletion = false;
			else if (!goalRun && prev.agentActive && !next.agentActive && !opts?.isActiveViewing)
				unseenCompletion = true;
			if (current && next === prev && unseenCompletion === prev.unseenCompletion) return state;
			return {
				unloadedCompletions: withoutCompletion(state.unloadedCompletions, sessionId),
				bySession: {
					...state.bySession,
					[sessionId]: {
						...next,
						olderHistoryPages: next.history === prev.history ? current?.olderHistoryPages : undefined,
						goalRun: next.agentActive && goalRun,
						sendReservation:
							next.agentActive && event.type !== "agent_start" ? current?.sendReservation : undefined,
						retryReservation: event.type === "agent_start" ? undefined : current?.retryReservation,
						unseenCompletion,
						pendingPermissions: current?.pendingPermissions ?? [],
						pendingDialogs: current?.pendingDialogs ?? [],
					},
				},
			};
		});
	},
	reserveSend: (sessionId) => {
		const token = Symbol();
		let reserved = false;
		set((state) => {
			const entry = state.bySession[sessionId] ?? EMPTY_ENTRY;
			if (entry.agentActive) return state;
			reserved = true;
			return {
				unloadedCompletions: withoutCompletion(state.unloadedCompletions, sessionId),
				bySession: {
					...state.bySession,
					[sessionId]: { ...entry, agentActive: true, unseenCompletion: false, sendReservation: token },
				},
			};
		});
		if (!reserved) return;
		return () =>
			set((state) => {
				const entry = state.bySession[sessionId];
				if (entry?.sendReservation !== token) return state;
				return {
					bySession: {
						...state.bySession,
						[sessionId]: { ...entry, agentActive: false, sendReservation: undefined },
					},
				};
			});
	},
	beginErrorRetry: (sessionId, card) => {
		set((state) => {
			const current = state.bySession[sessionId];
			if (!current) return state;
			const index = current.messages.indexOf(card);
			if (index < 0) return state;
			const messages = current.messages.filter((message) => message !== card);
			return {
				unloadedCompletions: withoutCompletion(state.unloadedCompletions, sessionId),
				bySession: {
					...state.bySession,
					[sessionId]: {
						...current,
						messages,
						agentActive: true,
						unseenCompletion: false,
						sendReservation: undefined,
						retryReservation: { card, index },
					},
				},
			};
		});
	},
	rollbackErrorRetry: (sessionId, card) => {
		set((state) => {
			const current = state.bySession[sessionId];
			const reservation = current?.retryReservation;
			if (!current || reservation?.card !== card) return state;
			const messages = [...current.messages];
			messages.splice(reservation.index, 0, card);
			return {
				bySession: {
					...state.bySession,
					[sessionId]: {
						...current,
						messages,
						agentActive: false,
						retryReservation: undefined,
					},
				},
			};
		});
	},
	appendOptimisticUser: (sessionId, input) => {
		useSessionViewStore.getState().ensure(sessionId);
		let id = "";
		set((state) => {
			// 新会话第一条时 entry 还不存在（首个事件才建）——自己补建，否则乐观气泡无处可放
			const current = state.bySession[sessionId] ?? EMPTY_ENTRY;
			const pending = appendOptimisticUserMessage(current, input);
			id = pending.id;
			return { bySession: { ...state.bySession, [sessionId]: { ...current, ...pending.state } } };
		});
		return id;
	},
	removeOptimisticUser: (sessionId, id) => {
		set((state) => {
			const current = state.bySession[sessionId];
			if (!current) return state;
			const next = removeOptimisticUserMessage(current, id);
			if (next === current) return state;
			return { bySession: { ...state.bySession, [sessionId]: { ...current, ...next } } };
		});
	},
	removeSteeringUser: (sessionId, itemId) => {
		set((state) => {
			const current = state.bySession[sessionId];
			if (!current) return state;
			const next = removeSteeringUserMessage(current, itemId);
			if (next === current) return state;
			return { bySession: { ...state.bySession, [sessionId]: { ...current, ...next } } };
		});
	},
	markCompletionSeen: (sessionId) => {
		set((state) => {
			const current = state.bySession[sessionId];
			const unloadedCompletions = withoutCompletion(state.unloadedCompletions, sessionId);
			if (!current?.unseenCompletion)
				return unloadedCompletions === state.unloadedCompletions ? state : { unloadedCompletions };
			return {
				unloadedCompletions,
				bySession: {
					...state.bySession,
					[sessionId]: { ...current, unseenCompletion: false },
				},
			};
		});
	},
	addPermission: (sessionId, req) => {
		set((state) => {
			const current = state.bySession[sessionId];
			return {
				bySession: {
					...state.bySession,
					[sessionId]: {
						...(current ?? { ...EMPTY_ENTRY }),
						pendingPermissions: [...(current?.pendingPermissions ?? []), req],
						phase: "awaiting_permission",
					},
				},
			};
		});
	},
	addExtensionDialog: (sessionId, req) => {
		set((state) => {
			const current = state.bySession[sessionId];
			return {
				bySession: {
					...state.bySession,
					[sessionId]: {
						...(current ?? { ...EMPTY_ENTRY }),
						pendingDialogs: [...(current?.pendingDialogs ?? []), req],
					},
				},
			};
		});
	},
	resolveExtensionDialog: (sessionId, requestId) => {
		set((state) => {
			const current = state.bySession[sessionId];
			if (!current) return state;
			const pendingDialogs = current.pendingDialogs.filter((d) => d.id !== requestId);
			if (pendingDialogs.length === current.pendingDialogs.length) return state;
			return {
				bySession: {
					...state.bySession,
					[sessionId]: { ...current, pendingDialogs },
				},
			};
		});
	},
	resolvePermission: (sessionId, requestId) => {
		set((state) => {
			const current = state.bySession[sessionId];
			if (!current) return state;
			const pendingPermissions = current.pendingPermissions.filter((p) => p.id !== requestId);
			return {
				bySession: {
					...state.bySession,
					[sessionId]: { ...current, pendingPermissions },
				},
			};
		});
	},
	resetSession: (sessionId, intent) => {
		useSessionViewStore.getState().forget(sessionId);
		// 删 key 而非写空 entry：读取点全部走 `?? EMPTY_ENTRY` / `?.`（selectTranscript 兜底），
		// 「会话无数据」状态与从未打开过的会话一致，也是 switchSession 懒加载的判定依据
		set((state) => {
			let unloadedCompletions = state.unloadedCompletions;
			if (intent !== "gc") unloadedCompletions = withoutCompletion(unloadedCompletions, sessionId);
			else if (state.bySession[sessionId]?.unseenCompletion)
				unloadedCompletions = new Set(unloadedCompletions).add(sessionId);
			if (!(sessionId in state.bySession))
				return unloadedCompletions === state.unloadedCompletions ? state : { unloadedCompletions };
			const bySession = { ...state.bySession };
			delete bySession[sessionId];
			return { bySession, unloadedCompletions };
		});
	},
	loadHistory: (sessionId, messages) => {
		useSessionViewStore.getState().ensure(sessionId);
		useSessionViewStore
			.getState()
			.prune(sessionId, sessionDetailKeys({ ...emptyTranscript(), messages }, sessionId));
		set((state) => {
			const current = state.bySession[sessionId];
			const notices =
				current?.messages.filter(
					(message) =>
						message.kind === "system" && !message.compact && !message.channelWake && !message.goalCompleted,
				) ?? [];
			const rebuilt = syncSteeringUserMessages({
				...(current ?? emptyTranscript()),
				messages: [...notices, ...messages],
				pendingMessages: current?.pendingMessages ?? [],
			});
			return {
				unloadedCompletions: withoutCompletion(state.unloadedCompletions, sessionId),
				bySession: {
					...state.bySession,
					[sessionId]: preserveErrorRetry(current, {
						messages: rebuilt.messages,
						goal: current?.goal,
						baselineToken: current?.baselineToken,
						baselineRevision: (current?.baselineRevision ?? 0) + 1,
						streaming: null,
						phase: "idle",
						agentActive: false,
						unseenCompletion:
							current?.goal?.status !== "active" &&
							(current?.unseenCompletion || state.unloadedCompletions.has(sessionId)),
						compacting: false,
						compactionPause: current?.compactionPause ?? null,
						summarizationRetry: null,
						pendingMessages: current?.pendingMessages ?? [],
						// loadHistory 只换消息流（backend 回放会话树完整分支），todo 列表保留
						todos: current?.todos ?? [],
						// 错误卡派生自消息流本身，pending 状态不穿越回放
						pendingLlmError: null,
						retrying: null,
						pendingPermissions: current?.pendingPermissions ?? [],
						pendingDialogs: current?.pendingDialogs ?? [],
					}),
				},
			};
		});
	},
	loadTodos: (sessionId, todos) => {
		set((state) => {
			const current = state.bySession[sessionId];
			return {
				bySession: {
					...state.bySession,
					[sessionId]: {
						...(current ?? { ...EMPTY_ENTRY }),
						todos,
					},
				},
			};
		});
	},
}));

/** 读取某会话的 transcript（不存在时返回共享空态，引用稳定避免重渲染循环） */
export function selectTranscript(state: TranscriptStore, sessionId: string | null): SessionEntry {
	if (!sessionId) return EMPTY_ENTRY;
	return state.bySession[sessionId] ?? EMPTY_ENTRY;
}

import type { AgentSession, AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { SessionMeta } from "@percho/shared";
import { createLogger } from "../log";
import type { PermissionModeRef } from "../permissions/extension";
import type { PermissionGate } from "../permissions/gate";
import type { ExtensionDialogHost } from "./extension-dialog-host";
import { deriveSessionTimes, fallbackSessionTimes } from "./meta";
import type { ReadOnlySessionView } from "./read-only-view";
import { emitSessionShutdown } from "./shutdown";

interface RegisteredSessionBase {
	modelFallbackMessage?: string;
	unsubscribe: () => void;
	cwd: string;
	/** 会话级权限确认队列（会话生命周期内唯一，随 entry 清理） */
	gate: PermissionGate;
	/** 扩展对话框宿主（每会话一个；GUI 停靠槽数据源，GUI-only 不进 LAN） */
	dialogs: ExtensionDialogHost;
	/** 会话权限模式引用（default 缺省；随工厂闭包注入求值链，不落盘） */
	modeRef: PermissionModeRef;
}
export type WritableRegisteredSession = RegisteredSessionBase & { session: AgentSession; readOnly?: false };
/** 检视者没有独立AgentSession，不能改变真正运行者的模型/工具/扩展上下文。 */
export type ReadOnlyRegisteredSession = RegisteredSessionBase & {
	session: ReadOnlySessionView;
	readOnly: true;
};
export type RegisteredSession = WritableRegisteredSession | ReadOnlyRegisteredSession;

const log = createLogger("session-registry");

/** Internal synchronous hooks; implementations must not return/await a Promise. */
export interface SessionDisposeHooks {
	beforeShutdown?: (entry: RegisteredSession) => void;
	afterDispose?: (entry: RegisteredSession) => void;
}

/** Instance-only ownership: no id lookup, SDK dispose, channel registry or trace dependency. */
export function releaseEntryResources(
	entry: Pick<RegisteredSession, "unsubscribe" | "gate" | "dialogs">,
): void {
	const failures: unknown[] = [];
	try {
		entry.unsubscribe();
	} catch (error) {
		failures.push(error);
	}
	try {
		entry.gate.dispose();
	} catch (error) {
		failures.push(error);
	}
	try {
		entry.dialogs.dispose();
	} catch (error) {
		failures.push(error);
	}
	if (failures.length) throw failures[0];
}

/** 维护 sessionId → AgentSession 实例（会话级状态单条记录：gate/dialogs/modeRef 都在 entry 上） */
export class SessionRegistry {
	private readonly sessions = new Map<string, RegisteredSession>();
	private readonly lastMeta = new WeakMap<RegisteredSession, SessionMeta>();

	/**
	 * 注册会话。同 sessionId 重复 add **同一个 entry** = 幂等；
	 * 不同 entry = 抛错，**绝不静默覆盖**：覆盖会把第一份实例的订阅/gate/dialogs 全泄漏，
	 * 而且再没人能 dispose 它。正常主路径走不到这里（`PiBackend.openSession` 在构造前就按
	 * sessionId 短路），这是并发/别名路径的最后防线；调用方负责清理刚构造的实例（见 wireSession）。
	 */
	add(entry: RegisteredSession): void {
		const existing = this.sessions.get(entry.session.sessionId);
		if (existing && existing !== entry) {
			throw new Error(`Session already registered: ${entry.session.sessionId}`);
		}
		this.sessions.set(entry.session.sessionId, entry);
	}

	get(sessionId: string): RegisteredSession | undefined {
		return this.sessions.get(sessionId);
	}

	has(sessionId: string): boolean {
		return this.sessions.has(sessionId);
	}

	/** entry 级清理：退订事件 + 权限队列/对话框宿主 dispose（session.dispose 由调用方先做，见 closeSession） */
	delete(sessionId: string): void {
		const entry = this.sessions.get(sessionId);
		if (!entry) return;
		try {
			releaseEntryResources(entry);
		} finally {
			this.sessions.delete(sessionId);
		}
	}

	/** Keep ownership when a resource refuses cleanup so archive can retry it. */
	deleteStrict(sessionId: string): void {
		const entry = this.sessions.get(sessionId);
		if (!entry) return;
		releaseEntryResources(entry);
		this.sessions.delete(sessionId);
	}

	list(): RegisteredSession[] {
		return [...this.sessions.values()];
	}

	toMeta(entry: RegisteredSession): SessionMeta {
		try {
			const meta = this.readMeta(entry);
			this.lastMeta.set(entry, meta);
			return meta;
		} catch (error) {
			// 坏掉的只读文件不能阻断其他会话列表；历史本身仍由来源层明确报错。
			const last = this.lastMeta.get(entry);
			if (entry.readOnly && last) return last;
			throw error;
		}
	}

	private readMeta(entry: RegisteredSession): SessionMeta {
		const { session, cwd } = entry;
		// 时间口径唯一出处见 meta.ts（spec D1）：header + entries 权威（与 SDK 磁盘枚举同语义，
		// 不能用文件 birthtime/mtime 替代——复制/恢复文件会改 birthtime，channel cursor 等
		// custom entry 也不该影响排序）；只有 header 读不出来时才退化到文件时间。
		// ⚠️ `sessionFile` 为空只出现在内存 manager（SessionManager.inMemory）：持久化会话的路径在
		// create 时就分配好（SDK session-manager 构造函数），但**文件内容**要等首条 user/assistant
		// 消息才落盘（1.0.4 的 `_hasConversation` 门控 `_persist`）——“是否落盘”一律用 existsSync。
		const times =
			deriveSessionTimes(session.sessionManager.getHeader(), session.sessionManager.getEntries()) ??
			fallbackSessionTimes(session.sessionFile);
		return {
			sessionId: session.sessionId,
			modelFallbackMessage: entry.modelFallbackMessage,
			sessionFile: session.sessionFile, // 内存 manager 才为空，见上（路径≠已落盘）
			cwd,
			name: session.sessionName,
			modelLabel: session.model?.name,
			model: session.model ? { provider: session.model.provider, modelId: session.model.id } : null,
			thinkingLevel: session.thinkingLevel,
			active: true,
			messageCount: session.messages.length,
			createdAt: times.createdAt,
			modifiedAt: times.modifiedAt,
			readOnly: entry.readOnly || undefined,
		};
	}

	disposeAll(hooks: SessionDisposeHooks = {}): void {
		// 与 closeSession 对称：逐 entry 全量清理（closeSession 已 dispose 的不在
		// registry，无双重释放路径）；清空 Map
		for (const [sessionId, entry] of [...this.sessions.entries()]) {
			try {
				hooks.beforeShutdown?.(entry);
			} catch (error) {
				log.warn("before shutdown failed", sessionId, error);
			}
			try {
				releaseEntryResources(entry);
			} catch (error) {
				log.warn("entry resource release failed", sessionId, error);
			}
			// 先把 session_shutdown 送给扩展（详见 emitSessionShutdown 注释），否则 MCP stdio
			// 子进程不会被回收。这条路径是 `before-quit` 的**同步**收尾（Electron 不会等 async
			// quit 钩子），所以只能 fire-and-forget —— 够用：`connection.close()` 里 kill 子进程
			// 是同步段发出的，剩下的等待交给进程消亡接管。
			emitSessionShutdown(entry.session).catch(() => {});
			try {
				entry.session.dispose();
			} catch (error) {
				log.warn("SDK dispose failed", sessionId, error);
			}
			this.sessions.delete(sessionId);
			try {
				hooks.afterDispose?.(entry);
			} catch (error) {
				log.warn("after dispose failed", sessionId, error);
			}
		}
	}
}

export type EventForwarder = (sessionId: string, event: AgentSessionEvent) => void;

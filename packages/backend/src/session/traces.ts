import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { createLogger } from "../log";
import { slimBulkyEvent, slimMessageUpdate } from "./event-slim";
import { TraceRecorder } from "./trace";

const log = createLogger("backend");

/** 会话事件 trace 的生命周期管理（每会话一个 recorder，与会话同目录） */
export class SessionTraces {
	private readonly recorders = new Map<string, TraceRecorder>();

	/** 为会话建立 trace（与会话同目录）；失败只告警不中断 */
	async start(sessionId: string, sessionDir: string | undefined): Promise<void> {
		if (!sessionDir) return;
		try {
			const recorder = await TraceRecorder.create(sessionDir, sessionId);
			this.recorders.set(sessionId, recorder);
		} catch (err) {
			log.warn("trace create failed", sessionId, err);
		}
	}

	/** 主会话与子代理共用诊断投影，不依赖调用者先经过界面瘦身。 */
	record(sessionId: string, event: AgentSessionEvent): void {
		this.recorders.get(sessionId)?.record(traceEvent(event));
	}

	/** 自定义观测行（合成 type=trace_custom；reducer 遇未知类型 no-op，replay 安全）。
	 *  不走 emitEvent → 不进 IPC/不进 UI——只落 trace 供灰度分析脚本直读（如蒸发批次） */
	recordCustom(sessionId: string, kind: string, data: unknown): void {
		this.recorders.get(sessionId)?.record({ type: "trace_custom", kind, data, ts: Date.now() });
	}

	/** 停止并落盘 trace */
	async stop(sessionId: string): Promise<void> {
		const recorder = this.recorders.get(sessionId);
		if (!recorder) return;
		this.recorders.delete(sessionId);
		await recorder.close();
	}

	/** 关闭全部（app 退出） */
	disposeAll(): void {
		for (const recorder of this.recorders.values()) {
			void recorder.close();
		}
		this.recorders.clear();
	}
}

/** Keep delivery order and source identity; entry bodies belong to session history, not diagnostic copies. */
function traceEvent(event: AgentSessionEvent): unknown {
	if (event.type === "agent_end") return { type: "agent_end", willRetry: event.willRetry };
	if (event.type === "message_update" && event.assistantMessageEvent.type === "toolcall_start") {
		const { contentIndex, partial } = event.assistantMessageEvent;
		return {
			type: "message_update",
			assistantMessageEvent: {
				type: "toolcall_start",
				contentIndex,
				partial: {
					content: partial.content.map((block) =>
						block.type === "toolCall" ? { type: block.type, name: block.name } : { type: block.type },
					),
				},
			},
		};
	}
	if (event.type === "entry_appended") {
		const { id, parentId, timestamp, type } = event.entry;
		return {
			type: "trace_custom",
			kind: "entry_appended",
			data: {
				id,
				parentId,
				timestamp,
				type,
				...("customType" in event.entry ? { customType: event.entry.customType } : {}),
			},
		};
	}
	return slimBulkyEvent(slimMessageUpdate(event));
}

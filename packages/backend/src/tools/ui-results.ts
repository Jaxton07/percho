import type { ExtensionContext, InlineExtension } from "@earendil-works/pi-coding-agent";
import {
	extractUiResult,
	isSubagentToolName,
	UI_RESULT_CUSTOM_TYPE,
	UI_RESULT_VERSION,
	type UiResult,
} from "@percho/shared";

/** Capture UI-only snapshots at the actual nested tool boundary, before codemode returns. */
export function makeUiResultsExtension(options: {
	onHost?: (append: (type: string, data: unknown) => void) => void;
	onTurnBoundary?: () => void;
	onSubagentCall?: (
		source: Pick<UiResult, "sourceEntryId" | "rootToolCallId" | "toolCallId" | "order">,
		ctx: ExtensionContext,
		append: (type: string, data: unknown) => void,
	) => void;
	isAlive: (sessionId: string) => boolean;
	onError: (
		source: { sessionId: string; toolCallId: string; kind: UiResult["payload"]["kind"] },
		error: unknown,
	) => void;
}): InlineExtension {
	return {
		name: "ui-results",
		factory: (pi) => {
			pi.on("session_start", () => {
				options.onHost?.((type, data) => pi.appendEntry(type, data));
			});
			const calls = new Map<string, { sourceEntryId: string; rootToolCallId: string; order: number }>();
			const nextOrder = new Map<string, number>();
			const finished = new Set<string>();
			let closed = false;
			const clear = () => {
				options.onTurnBoundary?.();
				calls.clear();
				nextOrder.clear();
				finished.clear();
			};
			pi.on("turn_start", clear);
			pi.on("turn_end", clear);
			pi.on("session_shutdown", () => {
				closed = true;
				clear();
			});
			pi.on("tool_execution_start", (event, ctx) => {
				if (closed || !options.isAlive(ctx.sessionManager.getSessionId())) return;
				if (event.parentToolCallId) {
					const parent = calls.get(event.parentToolCallId);
					if (!parent) return;
					const order = nextOrder.get(parent.rootToolCallId) ?? 0;
					nextOrder.set(parent.rootToolCallId, order + 1);
					calls.set(event.toolCallId, { ...parent, order });
				} else {
					if (!["codemode", "todo"].includes(event.toolName) && !isSubagentToolName(event.toolName)) return;
					const source = ctx.sessionManager
						.getBranch()
						.findLast((entry) => entry.type === "message" && entry.message.role === "assistant");
					if (
						source?.type !== "message" ||
						source.message.role !== "assistant" ||
						!source.message.content.some(
							(block) =>
								block.type === "toolCall" && block.id === event.toolCallId && block.name === event.toolName,
						)
					)
						return;
					calls.set(event.toolCallId, {
						sourceEntryId: source.id,
						rootToolCallId: event.toolCallId,
						order: 0,
					});
				}
				const call = calls.get(event.toolCallId);
				if (call && isSubagentToolName(event.toolName))
					options.onSubagentCall?.({ ...call, toolCallId: event.toolCallId }, ctx, (type, data) =>
						pi.appendEntry(type, data),
					);
			});
			pi.on("tool_execution_end", (event, ctx) => {
				const sessionId = ctx.sessionManager.getSessionId();
				if (closed || !options.isAlive(sessionId) || finished.has(event.toolCallId)) return;
				const call = calls.get(event.toolCallId);
				if (!call || (event.toolCallId === call.rootToolCallId && event.toolName !== "todo")) return;
				const payload = extractUiResult(event.toolName, event.result?.details, event.isError);
				if (
					!payload ||
					(payload.kind === "subagent" &&
						payload.runs.some((run) => run.shortId || run.status === "queued" || run.status === "running"))
				)
					return;
				finished.add(event.toolCallId);
				const data: UiResult = {
					version: UI_RESULT_VERSION,
					...call,
					toolCallId: event.toolCallId,
					timestamp: Date.now(),
					payload,
				};
				try {
					pi.appendEntry(UI_RESULT_CUSTOM_TYPE, data);
				} catch (error) {
					options.onError({ sessionId, toolCallId: event.toolCallId, kind: payload.kind }, error);
				}
			});
		},
	};
}

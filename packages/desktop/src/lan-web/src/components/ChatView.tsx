import { buildChatRows, type ChatRow, type UIMessage } from "@percho/shared";
import { type Ref, useEffect, useImperativeHandle } from "react";
import { t } from "../i18n";
import { useLanStore } from "../store";
import { chatCopy } from "./chat-copy";
import { MessageItem, type RenderSubagents, SubagentMessage } from "./MessageItem";
import { MetaGroup } from "./MetaGroup";
import { PermissionCard } from "./PermissionCard";
import { TodoStrip } from "./TodoStrip";
import { type ChatReadingPosition, useChatReading } from "./use-chat-reading";
import "./chat.css";

export type { ChatReadingPosition } from "./use-chat-reading";

export interface ChatViewHandle {
	/** With a triggering element, prefer its row over the first visible row and don't follow on return. */
	captureReadingPosition(preferred?: HTMLElement): ChatReadingPosition;
	restoreReadingPosition(position: ChatReadingPosition): void;
}

interface ChatViewProps {
	sessionId: string;
	isDark: boolean;
	onRespond?: (requestId: string, answer: "allowOnce" | "deny") => Promise<boolean>;
	renderSubagents?: RenderSubagents;
	ref?: Ref<ChatViewHandle>;
	/** Applied when mounting the same session (including when its history is still loading). */
	initialReadingPosition?: ChatReadingPosition;
}

/** tokens 千分缩写（12.4k 风格，对齐设计稿用量行） */
function formatTokens(n: number): string {
	if (n < 1000) return String(n);
	const k = n / 1000;
	return `${k >= 100 ? Math.round(k) : k.toFixed(1).replace(/\.0$/, "")}k`;
}

/** Local reducer ids can change on reconnect, and h0 can refer to a different message after truncation.
 * Anchor on the user turn's original timestamp and row position within that turn instead. */
function rowAnchors(rows: ChatRow[], messages: UIMessage[]) {
	const times = new Map(messages.map((message) => [message.id, message.timestamp]));
	const seen = new Map<string, number>();
	let turn: number | undefined;
	return rows.map((row) => {
		const kind =
			row.kind === "message" ? row.message.kind : row.kind === "streamingSubagents" ? "subagent" : row.kind;
		if (row.kind === "message" && row.message.kind === "user" && !row.message.pending)
			turn = row.message.timestamp;
		const runs =
			row.kind === "streamingSubagents"
				? row.runs
				: row.kind === "message" && row.message.kind === "subagent"
					? row.message.runs
					: undefined;
		const shortId = runs?.find((run) => run.shortId)?.shortId;
		const timestamp =
			row.kind === "message" && !row.streaming
				? row.message.timestamp
				: row.kind === "metaGroup"
					? times.get(row.items[0]?.sourceId ?? "")
					: undefined;
		const identity = shortId
			? `subagent:${shortId}`
			: turn !== undefined
				? `turn:${turn}:${kind}`
				: timestamp !== undefined
					? `prefix:${timestamp}:${kind}`
					: undefined;
		if (identity === undefined) return undefined;
		const occurrence = seen.get(identity) ?? 0;
		seen.set(identity, occurrence + 1);
		return `row:${identity}:${occurrence}`;
	});
}

/** Shared transcript rows, with one reading position per mounted session. */
export function ChatView(props: ChatViewProps) {
	return <Conversation key={props.sessionId} {...props} />;
}

function Conversation({
	sessionId,
	isDark,
	onRespond,
	renderSubagents,
	ref,
	initialReadingPosition,
}: ChatViewProps) {
	const transcript = useLanStore((s) => s.transcripts[sessionId]);
	const view = useLanStore((s) => s.views[sessionId]);
	const truncated = useLanStore((s) => s.truncated[sessionId]);
	const perms = useLanStore((s) => s.pendingPerms[sessionId]);
	const remoteControl = useLanStore((s) => s.remoteControl);
	const loadTranscript = useLanStore((s) => s.loadTranscript);
	const historyStatus = useLanStore((s) => s.historyStatus[sessionId]);
	const seeded = useLanStore((s) => s.seeded);
	const reading = useChatReading(sessionId, Boolean(transcript), initialReadingPosition);
	useImperativeHandle(
		ref,
		() => ({
			captureReadingPosition: reading.capture,
			restoreReadingPosition: reading.restore,
		}),
		[reading.capture, reading.restore],
	);

	// 历史会话：无 transcript 种子时按需拉取（GET /api/sessions/:id/transcript）
	useEffect(() => {
		if (seeded && !transcript) void loadTranscript(sessionId);
	}, [seeded, transcript, sessionId, loadTranscript]);

	if (!transcript) {
		return (
			<div className="empty mobile-error" role="status">
				{t(
					historyStatus === "missing"
						? "chat.missing"
						: historyStatus === "unavailable"
							? "chat.unavailable"
							: "chat.loading",
				)}
				{historyStatus === "unavailable" && (
					<button type="button" onClick={() => void loadTranscript(sessionId)}>
						{t("chat.retry")}
					</button>
				)}
			</div>
		);
	}

	const rows = buildChatRows(transcript, sessionId);
	const anchors = rowAnchors(rows, transcript.messages);

	return (
		<div className="lan-chat">
			<div
				className="chat-scroll"
				ref={reading.scrollRef}
				tabIndex={-1}
				onScroll={reading.onScroll}
				onClickCapture={(event) => {
					if (!(event.target instanceof Element)) return;
					const toggle = event.target.closest<HTMLElement>("summary, [data-chat-disclosure]");
					if (toggle) reading.holdForDisclosure(toggle);
				}}
			>
				<div ref={reading.contentRef} className="chat-content">
					{truncated && <div className="truncated-note">{t("chat.truncated")}</div>}
					{rows.length === 0 && !transcript.agentActive && <div className="empty">{t("chat.empty")}</div>}
					{transcript.todos.length > 0 && (
						<div data-chat-anchor="todos">
							<TodoStrip todos={transcript.todos} />
						</div>
					)}
					{rows.map((row, i) => {
						if (row.kind === "turnDiff") return null;
						return (
							<div key={row.key} className="lan-chat-row" data-chat-anchor={anchors[i]}>
								{row.kind === "metaGroup" ? (
									<MetaGroup
										items={row.items}
										working={row.working}
										endImmediately={row.endImmediately}
										subagentCount={row.subagentCount}
										subagentActive={Boolean(row.activeSubagent)}
										isDark={isDark}
									/>
								) : row.kind === "streamingSubagents" ? (
									<SubagentMessage runs={row.runs} render={renderSubagents} />
								) : (
									<MessageItem
										message={row.message}
										isDark={isDark}
										enter={false}
										streaming={row.streaming}
										metaInGroup={row.metaInGroup}
										renderSubagents={renderSubagents}
									/>
								)}
							</div>
						);
					})}
					{(perms ?? []).map((request) => (
						<div key={request.id} data-chat-anchor={`permission:${request.id}`}>
							<PermissionCard request={request} remoteControl={remoteControl} onRespond={onRespond} />
						</div>
					))}
					{/* 用量行（StatusBar 拆解后 tokens 落点）：有 stats 时显示 */}
					{view?.stats && (
						<div className="usage-line">
							{t("chat.usage", {
								in: formatTokens(view.stats.inputTokens),
								out: formatTokens(view.stats.outputTokens),
							})}
						</div>
					)}
					{!remoteControl && !view && <p className="chat-readonly">{t("chat.historyReadonly")}</p>}
				</div>
			</div>
			{reading.showLatest && (
				<button type="button" className="lan-chat-latest" onClick={reading.goLatest}>
					{chatCopy.latest}
				</button>
			)}
		</div>
	);
}

import { buildChatRows, type LanSubagentInspection, subagentUiStatus } from "@percho/shared";
import { useLayoutEffect, useRef } from "react";
import { t } from "../i18n";
import { ChatProgress } from "./ChatProgress";
import { chatCopy } from "./chat-copy";
import { MessageItem, SubagentMessage } from "./MessageItem";
import { MetaGroup } from "./MetaGroup";
import { subagentCopy, subagentStatus } from "./subagent-copy";
import { useChatReading } from "./use-chat-reading";

export function SubagentBack({ onClick }: { onClick: () => void }) {
	return (
		<button type="button" className="mobile-menu" aria-label={subagentCopy.back} onClick={onClick}>
			<svg
				aria-hidden="true"
				viewBox="0 0 24 24"
				width="20"
				height="20"
				fill="none"
				stroke="currentColor"
				strokeWidth="1.8"
				strokeLinecap="round"
				strokeLinejoin="round"
			>
				<path d="m12 5-7 7 7 7M5 12h14" />
			</svg>
		</button>
	);
}

export function SubagentInspection({
	id,
	title,
	snapshot,
	connection,
	isDark,
}: {
	id: string;
	title: string;
	snapshot: LanSubagentInspection | null;
	connection: "connected" | "reconnecting" | "missing";
	isDark: boolean;
}) {
	const heading = useRef<HTMLHeadingElement>(null);
	const reading = useChatReading(id, Boolean(snapshot));
	useLayoutEffect(() => {
		heading.current?.focus({ preventScroll: true });
	}, []);
	const rows = snapshot ? buildChatRows(snapshot.state, id) : [];
	// Full baselines may change reducer IDs. Keep child reading anchors by role/time/part instead.
	const occurrences = new Map<string, number>();
	return (
		<section className="lan-inspection-page" aria-labelledby="lan-inspection-title">
			<div className="lan-inspection-head">
				<h1 id="lan-inspection-title" className="lan-inspection-heading" tabIndex={-1} ref={heading}>
					{title}
				</h1>
				<p className="lan-inspection-status" role="status">
					{connection === "missing"
						? subagentCopy.missing
						: connection === "reconnecting"
							? t("conn.reconnecting")
							: snapshot && subagentStatus(subagentUiStatus(snapshot.status))}
				</p>
			</div>
			<div className="lan-chat">
				{snapshot && (
					<ChatProgress
						sessionId={id}
						inspectChild
						todos={snapshot.state.todos}
						active={snapshot.state.agentActive}
					/>
				)}
				<div className="chat-scroll" ref={reading.scrollRef} onScroll={reading.onScroll} tabIndex={-1}>
					<div className="chat-content" ref={reading.contentRef}>
						{snapshot?.truncated && <p className="truncated-note">{t("chat.truncated")}</p>}
						{snapshot && rows.length === 0 && !snapshot.state.agentActive && (
							<div className="empty">{t("chat.empty")}</div>
						)}
						{rows.map((row) => {
							if (row.kind === "turnDiff") return null;
							const stem =
								row.kind === "message"
									? `${row.message.kind}:${row.streaming ? "live" : row.message.timestamp}`
									: row.kind;
							const ordinal = occurrences.get(stem) ?? 0;
							occurrences.set(stem, ordinal + 1);
							const key = `${stem}:${ordinal}`;
							return (
								<div key={key} data-chat-anchor={key} className="lan-chat-row">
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
										<SubagentMessage runs={row.runs} />
									) : (
										<MessageItem
											message={row.message}
											isDark={isDark}
											enter={false}
											streaming={row.streaming}
											metaInGroup={row.metaInGroup}
										/>
									)}
								</div>
							);
						})}
					</div>
				</div>
				{reading.showLatest && (
					<button type="button" className="lan-chat-latest" onClick={reading.goLatest}>
						{chatCopy.latest}
					</button>
				)}
			</div>
			<p className="lan-inspection-readonly">{subagentCopy.readonly}</p>
		</section>
	);
}

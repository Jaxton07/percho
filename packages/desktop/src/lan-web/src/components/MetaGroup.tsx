import { dotsFromItems, type MetaItem, summarizeCategories, type UIToolCall } from "@percho/shared";
import { useEffect, useId, useState } from "react";
import { ThinkingOrb } from "thinking-orbs";
import {
	type ActivityStatus,
	activityStatus,
	contributesActivity,
	nestedToolActivity,
	STATUS,
	translateActivityStatus,
} from "../../../chat-presentation/activity-status";
import { summaryLabel, toolNameKey } from "../../../chat-presentation/labels";
import { useActivityStatusPlayback } from "../../../chat-presentation/use-activity-status-playback";
import { tChat } from "./chat-copy";
import "./meta-status.css";
import { ToolCard } from "./ToolCard";
import { useShownWorking } from "./use-shown-working";

function toolActivity(
	name: string,
	tool?: UIToolCall,
	nested?: MetaItem["nestedActivities"],
): ActivityStatus {
	const child = nestedToolActivity(tool, nested);
	const finished = tool?.state === "done" || tool?.state === "error";
	const status = child
		? activityStatus(child.name, child.args, Boolean(child.scheduleStatus), child.scheduleStatus)
		: activityStatus(name, tool?.id ? tool.args : undefined, finished, tool?.scheduleStatus);
	// An unrecognized extension name is useful in details, not as a live status.
	return !status || (status.kind === "legacy" && !toolNameKey(status.name)) ? STATUS.working : status;
}

/** Classify only projected tool fields, never thinking, streaming argument previews or tool output. */
function currentActivity(items: MetaItem[], subagentActive: boolean): ActivityStatus {
	for (let i = items.length - 1; i >= 0; i--) {
		const item = items[i];
		if (!item) continue;
		// A projected running tool doesn't require a streaming preview to be shown.
		const running = item.tools.findLast(
			(tool) => tool.state === "running" && !tool.activityRootId && contributesActivity(tool.name),
		);
		if (running) return toolActivity(running.name, running, item.nestedActivities);
		const latest = item.activity?.findLast(
			(entry) => entry.kind === "thinking" || contributesActivity(entry.name),
		);
		if (latest?.kind === "tool") {
			const tool = item.tools.findLast(
				(candidate) =>
					!candidate.activityRootId &&
					candidate.name === latest.name &&
					(candidate.blockIndex === undefined || latest.id === `c${candidate.blockIndex}`),
			);
			return toolActivity(latest.name, tool, item.nestedActivities);
		}
		if (latest) return subagentActive ? STATUS.subagent : STATUS.thinking;
	}
	return subagentActive ? STATUS.subagent : STATUS.working;
}

function WorkingAvatar({ isDark, reduced }: { isDark: boolean; reduced: boolean }) {
	// Percho's patched thinking-orbs takes pause ownership out of the library.
	const [hidden, setHidden] = useState(() => document.hidden);
	useEffect(() => {
		const update = () => setHidden(document.hidden);
		document.addEventListener("visibilitychange", update);
		update();
		return () => document.removeEventListener("visibilitychange", update);
	}, []);
	return (
		<ThinkingOrb
			state="connecting"
			size={20}
			theme={isDark ? "dark" : "light"}
			paused={hidden || reduced}
			aria-hidden="true"
		/>
	);
}

function WorkingStatus({ status, isDark }: { status: ActivityStatus; isDark: boolean }) {
	const { current, reduced, root, words, label } = useActivityStatusPlayback({
		status,
		translate: tChat,
		language: navigator.language,
	});
	return (
		<>
			<span className="lan-meta-avatar" aria-hidden="true">
				<WorkingAvatar isDark={isDark} reduced={reduced} />
			</span>
			<span ref={root} className="lan-meta-activity">
				<span ref={words} className="lan-meta-activity-words">
					<span ref={label} className="lan-meta-label" data-working="">
						{translateActivityStatus(current, tChat)}
					</span>
				</span>
			</span>
		</>
	);
}

export function MetaGroup({
	items,
	working,
	endImmediately,
	subagentCount,
	subagentActive,
	isDark,
}: {
	items: MetaItem[];
	working: boolean;
	endImmediately: boolean;
	subagentCount: number;
	subagentActive: boolean;
	isDark: boolean;
}) {
	const [expanded, setExpanded] = useState(false);
	const detailsId = useId();
	const dots = dotsFromItems(items);
	const shownWorking = useShownWorking(working, endImmediately);
	const hasDetails = items.some((item) => item.thinking || item.tools.length);
	const open = expanded && hasDetails;

	return (
		<div className="lan-meta">
			<button
				type="button"
				className="lan-meta-head"
				data-chat-disclosure=""
				aria-expanded={hasDetails ? open : undefined}
				aria-controls={hasDetails ? detailsId : undefined}
				disabled={!hasDetails}
				onClick={() => setExpanded(!open)}
			>
				<span className="lan-meta-line">
					{shownWorking ? (
						<WorkingStatus status={currentActivity(items, subagentActive)} isDark={isDark} />
					) : (
						<span className="lan-meta-label">
							{summarizeCategories(items, subagentCount)
								.map((segment) => summaryLabel(tChat, segment))
								.join(" · ") || tChat("message.worked")}
						</span>
					)}
				</span>
				{dots.length > 0 && (
					<span className="lan-meta-dots" aria-hidden="true">
						{dots.map((dot) => (
							<i key={dot.key} data-state={dot.state} />
						))}
					</span>
				)}
			</button>
			{hasDetails && (
				<div id={detailsId} className="lan-meta-body" hidden={!open}>
					{open &&
						items.map((item, i) => (
							<div key={item.sourceId ?? item.tools[0]?.key ?? i}>
								{item.thinking && (
									<details className="meta-thinking">
										<summary>{tChat("message.thinking")}</summary>
										<div className="meta-thinking-body">{item.thinking}</div>
									</details>
								)}
								{item.tools.map((tool) => (
									<ToolCard key={tool.key} tool={tool} />
								))}
							</div>
						))}
				</div>
			)}
		</div>
	);
}

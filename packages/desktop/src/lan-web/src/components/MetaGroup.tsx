import {
	categoryOf,
	dotsFromItems,
	type MetaItem,
	type SummarySegment,
	summarizeCategories,
} from "@percho/shared";
import { useEffect, useId, useState } from "react";
import { ThinkingOrb } from "thinking-orbs";
import { t } from "../i18n";
import { chatCopy } from "./chat-copy";
import { ToolCard } from "./ToolCard";
import { useShownWorking } from "./use-shown-working";

function summaryLabel(seg: SummarySegment): string {
	switch (seg.category) {
		case "read":
			return t("meta.read", { n: seg.count });
		case "edit":
			return t("meta.edit", { n: seg.count });
		case "explore":
			return t("meta.explore", { n: seg.count });
		case "search":
			return t("meta.search", { n: seg.count });
		case "bash":
			return t("meta.bash", { n: seg.count });
		case "mcp":
			return `${seg.server ?? seg.name} ×${seg.count}`;
		case "subagent":
			return t("meta.subagents", { n: seg.count });
		default:
			return `${seg.name} ×${seg.count}`;
	}
}

function toolActivity(name: string): string {
	const category = categoryOf(name);
	if (category === "read" || category === "explore" || category === "search" || name === "find")
		return chatCopy.inspect;
	if (category === "edit") return chatCopy.edit;
	if (category === "bash" || name === "codemode") return chatCopy.command;
	if (name === "webfetch" || name === "web_search") return chatCopy.web;
	if (name === "subagent") return chatCopy.subagent;
	return t("meta.working");
}

/** Only use the sanitized event kind and known tool names, never inspect activity text or args. */
function activityLabel(items: MetaItem[], subagentActive: boolean): string {
	for (let i = items.length - 1; i >= 0; i--) {
		const item = items[i];
		if (!item) continue;
		// An execution start can arrive without a matching streaming toolcall_start.
		const running = item.tools.findLast((tool) => tool.state === "running");
		if (running) return toolActivity(running.name);
		const latest = item.activity?.at(-1);
		if (latest) {
			if (latest.kind === "tool") return toolActivity(latest.name);
			return subagentActive ? chatCopy.subagent : chatCopy.thinking;
		}
	}
	return subagentActive ? chatCopy.subagent : t("meta.working");
}

function WorkingAvatar({ isDark }: { isDark: boolean }) {
	// Percho's patched thinking-orbs takes pause ownership out of the library.
	const [paused, setPaused] = useState(() => document.hidden);
	useEffect(() => {
		const update = () => setPaused(document.hidden);
		document.addEventListener("visibilitychange", update);
		update();
		return () => document.removeEventListener("visibilitychange", update);
	}, []);
	return (
		<ThinkingOrb
			state="connecting"
			size={20}
			theme={isDark ? "dark" : "light"}
			paused={paused}
			aria-hidden="true"
		/>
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
	const label = shownWorking
		? activityLabel(items, subagentActive)
		: summarizeCategories(items, subagentCount).map(summaryLabel).join(" · ") || t("meta.worked");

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
					<span className="lan-meta-avatar" aria-hidden="true">
						{shownWorking && <WorkingAvatar isDark={isDark} />}
					</span>
					<span className="lan-meta-label" data-working={shownWorking || undefined}>
						{label}
					</span>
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
										<summary>{t("meta.thinking")}</summary>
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

import type { ActiveSubagent, MetaItem, UIToolCall } from "@percho/shared";

export type { ActiveSubagent } from "@percho/shared";

import { useEffect, useMemo, useReducer } from "react";
import { activityStatus, contributesActivity, STATUS } from "./activity-status";

/** Read the current group's activity, never reconstruct or summarize growing output. */
export function useActivityStatus(items: MetaItem[], working: boolean, activeSubagent?: ActiveSubagent) {
	const [, tick] = useReducer((n: number) => n + 1, 0);
	let tool: UIToolCall | undefined;
	let nested: MetaItem["nestedActivities"];
	let name: string | undefined;
	let source: string | undefined;
	let blockIndex: number | undefined;
	let latestThinking: string | undefined;
	let foundLatest = false;
	for (let i = items.length - 1; i >= 0; i--) {
		const item = items[i];
		if (!item) continue;
		for (let j = (item.activity?.length ?? 0) - 1; j >= 0; j--) {
			const entry = item.activity?.[j];
			if (!entry) continue;
			if (!foundLatest) {
				foundLatest = true;
				if (entry.kind === "thinking") latestThinking = `${item.sourceId ?? i}:${entry.id}`;
			}
			if (entry.kind !== "tool" || !contributesActivity(entry.name)) continue;
			name = entry.name;
			source = item.sourceId;
			tool = item.tools.findLast(
				(candidate) =>
					!candidate.activityRootId &&
					candidate.name === entry.name &&
					(candidate.blockIndex === undefined || entry.id === `c${candidate.blockIndex}`),
			);
			blockIndex = tool?.blockIndex;
			break;
		}
		// Committed messages have no activity array. Keep their last tool even when
		// the newer streaming message has already emitted a thinking segment.
		if (!name) {
			tool = item.tools.findLast(
				(candidate) => !candidate.activityRootId && contributesActivity(candidate.name),
			);
			if (tool) {
				name = tool.name;
				source = item.sourceId;
				blockIndex = tool.blockIndex;
			}
		}
		if (name) {
			nested = item.nestedActivities;
			break;
		}
	}
	const nestedForRoot = tool?.name === "codemode" ? nested : undefined;
	const child =
		nestedForRoot?.findLast(
			(a) => a.rootId === tool?.id && !a.scheduleStatus && contributesActivity(a.name),
		) ?? nestedForRoot?.findLast((a) => a.rootId === tool?.id && a.scheduleStatus);
	if (child) name = child.name;
	const args = child ? child.args : tool?.id ? tool.args : undefined;
	const scheduleResult = child ? child.scheduleStatus : tool?.scheduleStatus;
	const finished = child ? Boolean(child.scheduleStatus) : tool?.state === "done" || tool?.state === "error";
	const mapped = useMemo(() => {
		if (name === "show_chart" && tool?.state === "done") return STATUS.chartReady;
		if (name === "show_chart" && tool?.state === "error") return STATUS.chartError;
		return name ? activityStatus(name, args, finished, scheduleResult) : undefined;
	}, [name, args, finished, scheduleResult, tool?.state]);
	const subagentIsLatest = Boolean(
		activeSubagent &&
			(!name ||
				source !== activeSubagent.sourceId ||
				blockIndex === undefined ||
				activeSubagent.blockIndex === undefined ||
				activeSubagent.blockIndex >= blockIndex),
	);
	const startedAt =
		!subagentIsLatest && mapped?.kind === "command" && tool?.state === "running" && tool.endedAt === undefined
			? (child?.startedAt ?? tool.startedAt)
			: undefined;
	useEffect(() => {
		if (!working || startedAt === undefined) return;
		const remaining = startedAt + 10_001 - Date.now();
		if (remaining <= 0) return;
		const recheck = () => tick();
		const timer = window.setTimeout(tick, Math.min(remaining, 2_147_483_647));
		window.addEventListener("focus", recheck);
		document.addEventListener("visibilitychange", recheck);
		return () => {
			window.clearTimeout(timer);
			window.removeEventListener("focus", recheck);
			document.removeEventListener("visibilitychange", recheck);
		};
	}, [working, startedAt]);
	return {
		status: subagentIsLatest
			? STATUS.subagent
			: startedAt !== undefined && Date.now() - startedAt > 10_000
				? STATUS.commandWaiting
				: (mapped ?? (latestThinking ? STATUS.thinking : STATUS.working)),
		thinkingId: latestThinking,
		hasRunningTool:
			Boolean(activeSubagent) ||
			items.some((item) => item.tools.some((candidate) => candidate.state === "running")),
	};
}

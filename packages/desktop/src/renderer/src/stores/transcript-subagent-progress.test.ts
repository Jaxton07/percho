import { emptyTranscript, reduceEvent, type SubagentRunData } from "@percho/shared";
import { expect, test } from "vitest";
import { useTranscriptStore } from "./transcript";

const run: SubagentRunData = {
	agent: "worker",
	parentSessionId: "parent",
	shortId: "A1",
	round: 1,
	title: "Current work",
	status: "running",
	activity: {
		scope: "current-round",
		lastActivityAt: 1,
		truncated: false,
		events: [{ at: 1, event: "tool_execution_end", tool: "read" }],
	},
	usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, contextPeak: 2, estimatedCostUsd: 0 },
};

test("identical real snapshots do not republish the transcript even when IPC creates new objects", () => {
	const store = useTranscriptStore.getState();
	store.resetSession("parent");
	store.applyEvent("parent", { type: "subagent_update", runs: [run] });
	const previous = useTranscriptStore.getState();
	store.applyEvent("parent", { type: "subagent_update", runs: structuredClone([run]) });
	expect(useTranscriptStore.getState()).toBe(previous);
});

test("new activity is readable without invalidating unrelated history, streaming or unchanged workers", () => {
	const other: SubagentRunData = { ...run, shortId: "A2", title: "Other work" };
	let state = reduceEvent(emptyTranscript(), {
		type: "tool_execution_start",
		toolCallId: "root",
		toolName: "subagent",
		args: { tasks: [{ task: "Current work" }] },
	});
	state = {
		...state,
		messages: [
			{ kind: "subagent", id: "history", timestamp: 1, runs: [{ ...run, key: "card", status: "running" }] },
		],
	};
	state = reduceEvent(state, { type: "subagent_update", runs: [run, other] });
	const changed = structuredClone(run);
	changed.tokens = 20;
	changed.usage = { input: 1, output: 20, cacheRead: 0, cacheWrite: 0, contextPeak: 21, estimatedCostUsd: 0 };
	changed.activity = {
		scope: "current-round",
		lastActivityAt: 2,
		truncated: false,
		events: [{ at: 1, event: "tool_execution_end", tool: "read" }],
	};
	const next = reduceEvent(state, { type: "subagent_update", runs: [changed, structuredClone(other)] });
	expect(next.subagents?.[0]?.activity?.lastActivityAt).toBe(2);
	expect(next.subagents?.[0]?.tokens).toBe(20);
	expect(next.subagents?.[0]?.usage?.output).toBe(20);
	expect(next.subagents?.[1]).toBe(state.subagents?.[1]);
	expect(next.messages).toBe(state.messages);
	expect(next.streaming).toBe(state.streaming);
	const usageOnly = {
		...changed,
		tokens: 40,
		usage: { ...changed.usage, output: 40 },
		summary: { durationMs: 100, failedCommands: 0, commands: [], changedFiles: [] },
	};
	const observed = reduceEvent(next, { type: "subagent_update", runs: [usageOnly, other] });
	expect(observed.subagents?.[0]).toMatchObject({ tokens: 40, usage: { output: 40 } });
	expect(observed.messages).toBe(next.messages);
	expect(observed.streaming).toBe(next.streaming);
	const finished = reduceEvent(observed, {
		type: "subagent_update",
		runs: [{ ...usageOnly, status: "done", sessionFile: "/synthetic/child.jsonl" }, other],
	});
	expect(finished.messages).not.toBe(next.messages);
	expect(finished.messages[0]).toMatchObject({
		runs: [{ status: "done", sessionFile: "/synthetic/child.jsonl" }],
	});
});

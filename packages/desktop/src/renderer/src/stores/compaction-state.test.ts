import type { PendingMessage, SessionEvent } from "@percho/shared";
import { emptyTranscript, reduceEvent } from "@percho/shared";
import { describe, expect, it } from "vitest";

/** 测试夹具：造一条待发送项（身份只要求在本用例内可区分）。 */
const pending = (text: string): PendingMessage => ({ id: text, kind: "queue", text, images: [] });

describe("channel wake pause state", () => {
	it("retains the pause across settlement and clears only on its event", () => {
		const pause = { reason: "failed" as const, message: "offline", timestamp: 123 };
		let state = reduceEvent(emptyTranscript(), { type: "channel_wake_pause", pause });
		state = reduceEvent(state, { type: "agent_settled", aborted: false });
		expect(state.channelWakePause).toEqual(pause);
		state = reduceEvent(state, { type: "channel_wake_pause", pause: null });
		expect(state.channelWakePause).toBeNull();
	});
});

describe("compaction pause state", () => {
	const replay = (row: string) => JSON.parse(row) as SessionEvent;
	const legacyPause = replay(
		'{"type":"compaction_pause","pause":{"reason":"failed","errorMessage":"network unavailable"}}',
	);

	it("replays a legacy pause with its queue through settlement and explicit release", () => {
		let state = reduceEvent(emptyTranscript(), {
			type: "pending_messages",
			pendingMessages: [{ id: "pending", kind: "queue", text: "pending", images: [] }],
		});
		state = reduceEvent(state, { type: "compaction_start", reason: "threshold" });
		state = reduceEvent(state, legacyPause);
		state = reduceEvent(state, { type: "agent_settled", aborted: false });
		expect(state).toMatchObject({
			compactionPause: { reason: "failed" },
			pendingMessages: [pending("pending")],
			compacting: false,
			agentActive: false,
			phase: "idle",
		});
		state = reduceEvent(state, replay('{"type":"compaction_pause","pause":null}'));
		expect(state.compactionPause).toBeNull();
		expect(state.pendingMessages).toEqual([{ id: "pending", kind: "queue", text: "pending", images: [] }]);
	});

	it.each(['{"type":"compaction_pause"}', '{"type":"compaction_pause","pause":{}}'])(
		"does not freeze a running transcript on an empty legacy trace event: %s",
		(row) => {
			const running = reduceEvent(emptyTranscript(), { type: "agent_start" });
			expect(reduceEvent(running, replay(row))).toMatchObject({
				compactionPause: null,
				agentActive: true,
				phase: "streaming",
			});
		},
	);

	it("keeps valid legacy diagnostics without trusting malformed optional fields", () => {
		const event = replay(
			'{"type":"compaction_pause","pause":{"reason":"failed","tokens":42,"errorMessage":{},"contextWindow":"bad"}}',
		);
		expect(reduceEvent(emptyTranscript(), event).compactionPause).toEqual({ reason: "failed", tokens: 42 });
	});

	it("does not carry a replayed pause into a new task", () => {
		const paused = reduceEvent(emptyTranscript(), legacyPause);
		expect(reduceEvent(paused, { type: "agent_start" })).toMatchObject({
			compactionPause: null,
			agentActive: true,
			phase: "streaming",
		});
	});

	it("shows retry progress without a premature error card, and clears it on cancellation", () => {
		let state = reduceEvent(emptyTranscript(), { type: "compaction_start", reason: "threshold" });
		state = reduceEvent(state, {
			type: "summarization_retry_scheduled",
			attempt: 2,
			maxAttempts: 3,
			delayMs: 4000,
			errorMessage: "fetch failed",
		});
		expect(state.summarizationRetry).toEqual({ attempt: 2, maxAttempts: 3, delayMs: 4000 });
		expect(state.messages.some((m) => m.kind === "error")).toBe(false);
		state = reduceEvent(state, {
			type: "compaction_end",
			reason: "threshold",
			aborted: true,
			willRetry: false,
			result: undefined,
		});
		expect(state.summarizationRetry).toBeNull();
		expect(state.compacting).toBe(false);
	});
});

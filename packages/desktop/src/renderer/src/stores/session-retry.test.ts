import type { PendingMessage } from "@percho/shared";
import {
	buildLlmUiError,
	emptyTranscript,
	environmentEntityKey,
	messagesToUIMessages,
	REMOTE_DAILY_UNAVAILABLE,
	reduceEvent,
	type SessionBaseline,
	type SessionEvent,
	type UIMessage,
} from "@percho/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { rememberDailyDirectory } from "../lib/daily";
import { canRetryError } from "../lib/error-retry";
import { installSessionBaseline } from "./session-baseline-install";
import { beginSessionBaseline, forgetSessionBoundary } from "./session-event-boundary";
import { installOlderHistory } from "./session-history-paging";
import { retryFailedTurn } from "./session-retry";
import { useTranscriptStore } from "./transcript";

/** 测试夹具：造一条待发送项（身份只要求在本用例内可区分）。 */
const pending = (text: string): PendingMessage => ({ id: text, kind: "queue", text, images: [] });

const { retry, prompt, toast, sessions } = vi.hoisted(() => ({
	retry: vi.fn(),
	prompt: vi.fn(),
	toast: vi.fn(),
	sessions: [] as Array<{ sessionId: string; cwd: string }>,
}));
vi.mock("./sessions", () => ({ useSessionsStore: { getState: () => ({ sessions }) } }));
vi.mock("../api", () => ({
	getPi: () => ({ forEnvironment: () => ({ retryLastFailedTurn: retry, prompt }) }),
}));
vi.mock("./toasts", () => ({ pushToast: toast }));

function errorCard(id = "failure", timestamp = 100): UIMessage {
	return {
		kind: "error",
		id,
		text: "",
		timestamp: 999, // 错误卡时间与响应 timestamp 故意不同
		error: { ...buildLlmUiError("fetch failed", 999), retryTarget: { timestamp, entryId: `entry-${id}` } },
	};
}
function seed(messages = [errorCard()]) {
	useTranscriptStore.getState().loadHistory("s", messages);
}
function deferRetryRejection(): (error: Error) => void {
	let reject!: (error: Error) => void;
	retry.mockReturnValue(
		new Promise<void>((_resolve, r) => {
			reject = r;
		}),
	);
	return reject;
}
beforeEach(() => {
	useTranscriptStore.setState({ bySession: {} });
	retry.mockReset().mockResolvedValue(undefined);
	prompt.mockReset();
	toast.mockReset();
	sessions.length = 0;
});

describe("failed turn retry", () => {
	it("blocks a loaded retired remote daily before reserving or calling SDK", async () => {
		const remote = { kind: "ssh", connectionId: "retry-guard", environmentId: "runtime" } as const;
		const root = environmentEntityKey(remote, "/agent/daily");
		rememberDailyDirectory(root);
		sessions.push({ sessionId: "s", cwd: environmentEntityKey(remote, "/agent/daily/sub") });
		seed();
		await retryFailedTurn("s", "failure");
		expect(retry).not.toHaveBeenCalled();
		expect(useTranscriptStore.getState().bySession.s?.agentActive).toBe(false);
		expect(toast).toHaveBeenCalledWith("warning", "toast.retryFailed", REMOTE_DAILY_UNAVAILABLE);
	});
	it.each(["/agent/daily", "/work/project"])("allows retry in local directory %s", async (cwd) => {
		sessions.push({ sessionId: "s", cwd });
		seed();
		await retryFailedTurn("s", "failure");
		expect(retry).toHaveBeenCalledOnce();
	});
	it("blocks retrying an old model failure while context compaction is paused", () => {
		seed();
		const store = useTranscriptStore.getState();
		expect(canRetryError(store.bySession.s, "failure")).toBe(true);
		store.applyEvent("s", { type: "compaction_pause", pause: { reason: "failed" } });
		expect(canRetryError(useTranscriptStore.getState().bySession.s, "failure")).toBe(false);
	});
	it("sends only failure ref, never re-sends user text, images or skill command", async () => {
		seed([
			{
				kind: "user",
				id: "user",
				timestamp: 1,
				text: "expanded skill",
				sourceText: "/skill:tdd task",
				images: [],
			},
			errorCard(),
		]);
		await retryFailedTurn("s", "failure");
		expect(retry).toHaveBeenCalledExactlyOnceWith({
			sessionId: "s",
			ref: { timestamp: 100, entryId: "entry-failure" },
		});
		expect(prompt).not.toHaveBeenCalled();
		expect(useTranscriptStore.getState().bySession.s?.messages.map((message) => message.id)).toEqual([
			"user",
		]);
	});

	it("reserves synchronously, so repeated clicks or a second card instance cannot send twice", async () => {
		seed();
		let resolve!: () => void;
		retry.mockReturnValue(
			new Promise<void>((r) => {
				resolve = r;
			}),
		);
		const first = retryFailedTurn("s", "failure");
		await retryFailedTurn("s", "failure");
		expect(retry).toHaveBeenCalledOnce();
		expect(useTranscriptStore.getState().bySession.s?.messages).toHaveLength(0);
		expect(useTranscriptStore.getState().bySession.s?.agentActive).toBe(true);
		expect(canRetryError(useTranscriptStore.getState().bySession.s, "failure")).toBe(false);
		resolve();
		await first;
	});

	it("replaces the hidden failure with a new failure after the retry starts", async () => {
		seed();
		let resolve!: () => void;
		retry.mockReturnValue(
			new Promise<void>((r) => {
				resolve = r;
			}),
		);
		const request = retryFailedTurn("s", "failure");
		expect(useTranscriptStore.getState().bySession.s?.messages).toHaveLength(0);
		const store = useTranscriptStore.getState();
		store.applyEvent("s", { type: "agent_start" });
		store.applyEvent("s", {
			type: "turn_end",
			message: { role: "assistant", timestamp: 456, stopReason: "error", errorMessage: "fetch failed again" },
			toolResults: [],
			retryEntryId: "entry-new",
		} as unknown as SessionEvent);
		store.applyEvent("s", { type: "agent_end", messages: [], willRetry: false });
		resolve();
		await request;
		const cards = useTranscriptStore
			.getState()
			.bySession.s?.messages.filter((message) => message.kind === "error");
		expect(cards).toHaveLength(1);
		expect(cards?.[0]?.id).not.toBe("failure");
		expect(cards?.[0]?.kind === "error" && cards[0].error.retryTarget).toEqual({
			timestamp: 456,
			entryId: "entry-new",
		});
	});

	it("preflight rejection reports error, releases local reservation and allows retry", async () => {
		seed();
		retry.mockRejectedValueOnce(new Error("busy"));
		await retryFailedTurn("s", "failure");
		expect(toast).toHaveBeenCalledWith("warning", "toast.retryFailed", "busy");
		expect(canRetryError(useTranscriptStore.getState().bySession.s, "failure")).toBe(true);
		await retryFailedTurn("s", "failure");
		expect(retry).toHaveBeenCalledTimes(2);
	});

	it("late rejection cannot clear an actual run or a reopened session", async () => {
		seed();
		let reject!: (error: Error) => void;
		retry.mockReturnValue(
			new Promise<void>((_resolve, r) => {
				reject = r;
			}),
		);
		const pending = retryFailedTurn("s", "failure");
		useTranscriptStore.getState().applyEvent("s", { type: "agent_start" });
		reject(new Error("stale request"));
		await pending;
		expect(useTranscriptStore.getState().bySession.s?.agentActive).toBe(true);
	});

	it("late rejection after another run fails does not restore the old card", async () => {
		seed();
		let reject!: (error: Error) => void;
		retry.mockReturnValue(
			new Promise<void>((_resolve, r) => {
				reject = r;
			}),
		);
		const request = retryFailedTurn("s", "failure");
		const store = useTranscriptStore.getState();
		store.applyEvent("s", { type: "agent_start" });
		store.applyEvent("s", {
			type: "turn_end",
			message: { role: "assistant", timestamp: 456, stopReason: "error", errorMessage: "new failure" },
			toolResults: [],
			retryEntryId: "new-entry",
		} as unknown as SessionEvent);
		store.applyEvent("s", { type: "agent_end", messages: [], willRetry: false });
		const before = useTranscriptStore.getState().bySession.s?.messages;
		reject(new Error("late"));
		await request;
		expect(useTranscriptStore.getState().bySession.s?.messages).toBe(before);
		expect(before?.some((message) => message.id === "failure")).toBe(false);
	});

	it("unrelated events during rejection do not leave optimistic active stuck", async () => {
		seed();
		let reject!: (error: Error) => void;
		retry.mockReturnValue(
			new Promise<void>((_resolve, r) => {
				reject = r;
			}),
		);
		const pending = retryFailedTurn("s", "failure");
		useTranscriptStore.getState().applyEvent("s", { type: "queue_update", steering: [], followUp: [] });
		reject(new Error("not accepted"));
		await pending;
		expect(useTranscriptStore.getState().bySession.s?.agentActive).toBe(false);
	});

	it("restores the card before an unrelated appended notice on rejection", async () => {
		seed();
		const reject = deferRetryRejection();
		const request = retryFailedTurn("s", "failure");
		useTranscriptStore
			.getState()
			.applyEvent("s", { type: "subagent_mutex", extensionPath: "ext", tools: ["tool"] });
		reject(new Error("not accepted"));
		await request;
		const entry = useTranscriptStore.getState().bySession.s;
		expect(entry?.messages.map((message) => message.kind)).toEqual(["error", "system"]);
		expect(canRetryError(entry, "failure")).toBe(true);
	});

	it("restores the card after a history page is prepended while retry is pending", async () => {
		forgetSessionBoundary("s");
		seed();
		const history = {
			generation: "g",
			sourceVersion: "v",
			hydrationToken: "t",
			hasOlder: true,
			cursor: "cursor",
			pageEntries: 1,
			pageTurns: 1,
		};
		useTranscriptStore.setState((state) => {
			const entry = state.bySession.s;
			if (!entry) throw new Error("missing session");
			return { bySession: { ...state.bySession, s: { ...entry, history } } };
		});
		const reject = deferRetryRejection();
		const request = retryFailedTurn("s", "failure");
		useTranscriptStore
			.getState()
			.applyEvent("s", { type: "subagent_mutex", extensionPath: "ext", tools: [] });
		expect(
			installOlderHistory("s", "g", "cursor", {
				messages: [{ kind: "user", id: "older", text: "older", images: [], timestamp: 1 }],
				history: { ...history, hasOlder: false, cursor: undefined },
			}),
		).toBe(true);
		reject(new Error("not accepted"));
		await request;
		expect(useTranscriptStore.getState().bySession.s?.messages.map((message) => message.kind)).toEqual([
			"user",
			"error",
			"system",
		]);
	});

	it("restores the card and clears optimistic active while preserving an unrelated permission", async () => {
		seed();
		const reject = deferRetryRejection();
		const request = retryFailedTurn("s", "failure");
		useTranscriptStore
			.getState()
			.addPermission("s", { id: "p", sessionId: "s", title: "t", message: "m", kind: "other" });
		reject(new Error("not accepted"));
		await request;
		const entry = useTranscriptStore.getState().bySession.s;
		expect(entry?.messages[0]?.id).toBe("failure");
		expect(entry?.agentActive).toBe(false);
		expect(entry?.phase).toBe("awaiting_permission");
		expect(entry?.pendingPermissions).toHaveLength(1);
	});

	it("keeps a retry reserved across a historical baseline and restores it if rejected", async () => {
		seed();
		const reject = deferRetryRejection();
		const request = retryFailedTurn("s", "failure");
		const replay = errorCard("failure");
		replay.id = "replayed-id";
		const token = beginSessionBaseline("s");
		expect(
			installSessionBaseline("s", token, {
				sequence: 0,
				transcript: { ...emptyTranscript(), messages: [replay] },
			} as SessionBaseline),
		).toBe(true);
		expect(useTranscriptStore.getState().bySession.s?.messages).toHaveLength(0);
		expect(useTranscriptStore.getState().bySession.s?.agentActive).toBe(true);
		await retryFailedTurn("s", "replayed-id");
		expect(retry).toHaveBeenCalledOnce();
		reject(new Error("not accepted"));
		await request;
		const entry = useTranscriptStore.getState().bySession.s;
		expect(entry?.messages[0]?.id).toBe("failure");
		expect(canRetryError(entry, "failure")).toBe(true);
	});

	it("does not roll back over a baseline showing a real active run", async () => {
		seed();
		const reject = deferRetryRejection();
		const request = retryFailedTurn("s", "failure");
		const token = beginSessionBaseline("s");
		const active = reduceEvent(emptyTranscript(), { type: "agent_start" });
		installSessionBaseline("s", token, { sequence: 1, transcript: active } as SessionBaseline);
		reject(new Error("late"));
		await request;
		const entry = useTranscriptStore.getState().bySession.s;
		expect(entry?.agentActive).toBe(true);
		expect(entry?.phase).toBe("streaming");
		expect(entry?.messages).toHaveLength(0);
	});

	it("late rejection cannot clear a reopened instance", async () => {
		seed();
		let reject!: (error: Error) => void;
		retry.mockReturnValue(
			new Promise<void>((_resolve, r) => {
				reject = r;
			}),
		);
		const pending = retryFailedTurn("s", "failure");
		useTranscriptStore.getState().resetSession("s");
		seed();
		useTranscriptStore.getState().applyEvent("s", { type: "agent_start" });
		reject(new Error("old instance"));
		await pending;
		expect(useTranscriptStore.getState().bySession.s?.agentActive).toBe(true);
	});

	it("old error is disabled after another task, response or error", async () => {
		for (const later of [
			{ kind: "user", id: "new", timestamp: 2, text: "next", images: [] } as UIMessage,
			{ kind: "assistant", id: "new", timestamp: 2, text: "done", thinking: "", tools: [] } as UIMessage,
			errorCard("new", 200),
		]) {
			seed([errorCard(), later]);
			await retryFailedTurn("s", "failure");
		}
		expect(retry).not.toHaveBeenCalled();
	});

	it("new run consumes old error target even if aborted without visible output", () => {
		seed();
		const store = useTranscriptStore.getState();
		store.applyEvent("s", { type: "agent_start" });
		store.applyEvent("s", { type: "agent_settled", aborted: true });
		expect(canRetryError(useTranscriptStore.getState().bySession.s, "failure")).toBe(false);
		expect(useTranscriptStore.getState().bySession.s?.messages[0]).toMatchObject({ kind: "error" });
	});

	it.each([
		{ agentActive: true },
		{ phase: "streaming" as const },
		{ compacting: true },
		{ pendingMessages: [pending("queued")] },
		{ retrying: { attempt: 1, maxAttempts: 2, delayMs: 1 } },
	])("disables retry while busy: %j", (busy) => {
		expect(canRetryError({ ...emptyTranscript(), messages: [errorCard()], ...busy }, "failure")).toBe(false);
	});

	it("legacy/missing target and stream-guard cards cannot submit an unsafe retry", async () => {
		const card = errorCard();
		if (card.kind === "error") delete card.error.retryTarget;
		seed([card]);
		await retryFailedTurn("s", "failure");
		expect(retry).not.toHaveBeenCalled();
	});

	it("live and replay cards carry original assistant identity, not card creation time", () => {
		const live = reduceEvent(
			reduceEvent(emptyTranscript(), {
				type: "turn_end",
				message: { role: "assistant", timestamp: 123, stopReason: "error", errorMessage: "fetch failed" },
				toolResults: [],
				retryEntryId: "entry-1",
			} as unknown as SessionEvent),
			{ type: "agent_end", messages: [], willRetry: false },
		);
		const liveCard = live.messages.find((message) => message.kind === "error");
		expect(liveCard?.kind === "error" && liveCard.error.retryTarget).toEqual({
			timestamp: 123,
			entryId: "entry-1",
		});
		const replay = messagesToUIMessages([
			{
				role: "assistant",
				timestamp: 123,
				entryId: "entry-1",
				stopReason: "error",
				errorMessage: "fetch failed",
				text: "",
				thinking: "",
				tools: [],
				images: [],
			},
		]);
		const replayCard = replay.find((message) => message.kind === "error");
		expect(replayCard?.kind === "error" && replayCard.error.retryTarget).toEqual({
			timestamp: 123,
			entryId: "entry-1",
		});
	});
});

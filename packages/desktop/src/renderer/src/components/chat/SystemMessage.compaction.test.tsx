// @vitest-environment happy-dom
import { emptyTranscript, reduceEvent, type SessionBaseline, type SessionEvent } from "@percho/shared";
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../i18n", () => ({
	useT: () => (key: string) => key,
	translate: (_language: string, key: string) => key,
	useI18nStore: { getState: () => ({ language: "en" }), subscribe: () => () => {} },
}));
const api = vi.hoisted(() => ({ retryLastFailedTurn: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../environment-api", () => ({ getExecutionApi: () => api }));

import { installSessionBaseline } from "../../stores/session-baseline-install";
import {
	acceptSessionEvent,
	beginSessionBaseline,
	forgetSessionBoundary,
} from "../../stores/session-event-boundary";
import { useTranscriptStore } from "../../stores/transcript";
import { MessageItem } from "./MessageItem";
import { SystemMessage } from "./SystemMessage";

vi.stubGlobal("React", React);
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
afterEach(() => {
	document.body.innerHTML = "";
});

describe("compaction events in the conversation", () => {
	it.each([1, 2])(
		"continues at baseline sequence %i without duplicating the failure, then retries an independent model failure",
		async (sequence) => {
			const sessionId = `compaction-baseline-${sequence}`;
			const start: SessionEvent = { type: "compaction_start", reason: "threshold" };
			const end: SessionEvent = {
				type: "compaction_end",
				reason: "threshold",
				aborted: false,
				willRetry: false,
				result: undefined,
				errorMessage: "fetch failed",
			};
			const pause: SessionEvent = { type: "compaction_pause", pause: { reason: "nothing-to-compact" } };
			const settled: SessionEvent = { type: "agent_settled", aborted: false };
			const send = (n: number, event: SessionEvent) =>
				acceptSessionEvent(sessionId, n, event, () =>
					useTranscriptStore.getState().applyEvent(sessionId, event),
				);
			const token = beginSessionBaseline(sessionId);
			const snapshotStart = reduceEvent(emptyTranscript(), start);
			const snapshot = sequence === 1 ? snapshotStart : reduceEvent(snapshotStart, end);
			send(1, start);
			send(2, end);
			send(3, pause);
			send(4, settled);
			const baseline = { sequence, transcript: snapshot } as SessionBaseline;
			expect(installSessionBaseline(sessionId, token, baseline)).toBe(true);
			send(2, end);
			const after = useTranscriptStore.getState().bySession[sessionId];
			expect(after?.messages).toHaveLength(1);
			expect(after?.messages[0]?.id).toBe(snapshotStart.messages[0]?.id);
			expect(after?.compacting).toBe(false);
			const host = document.createElement("div");
			document.body.append(host);
			const root = createRoot(host);
			const render = async () =>
				act(async () =>
					root.render(
						useTranscriptStore
							.getState()
							.bySession[sessionId]?.messages.map((message) => (
								<MessageItem key={message.id} message={message} sessionId={sessionId} />
							)),
					),
				);
			await render();
			expect(host.querySelectorAll("details")).toHaveLength(1);
			expect(host.textContent).toContain("compaction.errorTitle");
			expect(host.textContent).not.toContain("error.action.retry");
			expect(host.textContent).not.toContain("compaction.running");
			expect(host.textContent).not.toContain("compaction.pause");
			send(5, { type: "compaction_pause", pause: null });
			send(6, { type: "agent_start" });
			send(7, {
				type: "turn_end",
				message: {
					role: "assistant",
					stopReason: "error",
					errorMessage: "fetch failed",
					timestamp: 1720000000000,
				},
				retryEntryId: "assistant-entry",
				toolResults: [],
			} as unknown as SessionEvent);
			send(8, { type: "agent_end", messages: [], willRetry: false });
			send(9, settled);
			const messages = useTranscriptStore.getState().bySession[sessionId]?.messages ?? [];
			expect(messages.map((message) => message.kind)).toEqual(["system", "assistant", "error"]);
			expect(messages[2]).toMatchObject({
				kind: "error",
				error: { retryTarget: { timestamp: 1720000000000, entryId: "assistant-entry" } },
			});
			await render();
			expect(host.querySelectorAll("details")).toHaveLength(2);
			const retry = Array.from(host.querySelectorAll("button")).find((button) =>
				button.textContent?.includes("error.action.retry"),
			);
			expect(retry?.disabled).toBe(false);
			await act(async () => retry?.click());
			expect(api.retryLastFailedTurn).toHaveBeenCalledWith({
				sessionId,
				ref: { timestamp: 1720000000000, entryId: "assistant-entry" },
			});
			await act(async () => root.unmount());
			useTranscriptStore.getState().resetSession(sessionId);
			forgetSessionBoundary(sessionId);
		},
	);
	it("keeps separate failures and leaves cancellation as a lightweight state", () => {
		let state = emptyTranscript();
		for (let i = 0; i < 2; i++) {
			state = reduceEvent(state, { type: "compaction_start", reason: "threshold" });
			state = reduceEvent(state, {
				type: "compaction_end",
				reason: "threshold",
				aborted: false,
				willRetry: false,
				result: undefined,
				errorMessage: "fetch failed",
			});
		}
		state = reduceEvent(state, { type: "compaction_start", reason: "manual" });
		state = reduceEvent(state, {
			type: "compaction_end",
			reason: "manual",
			aborted: true,
			willRetry: false,
			result: undefined,
		});
		expect(state.messages.map((message) => message.kind === "system" && message.compact?.status)).toEqual([
			"error",
			"error",
			"cancelled",
		]);
		expect(new Set(state.messages.map((message) => message.id)).size).toBe(3);
		const cancelled = state.messages[2];
		if (cancelled?.kind !== "system") throw new Error("missing cancelled message");
		const html = renderToStaticMarkup(<SystemMessage message={cancelled} />);
		expect(html).toContain("compaction.cancelled");
		expect(html).not.toContain("<details");
		expect(html).not.toContain("<button");
	});
	it("distinguishes no available history from a real failure and cancellation", () => {
		let state = reduceEvent(emptyTranscript(), { type: "compaction_start", reason: "manual" });
		state = reduceEvent(state, {
			type: "compaction_end",
			reason: "manual",
			aborted: false,
			willRetry: false,
			result: undefined,
			errorMessage: "Compaction failed: Nothing to compact (session too small)",
		});
		const message = state.messages[0];
		if (message?.kind !== "system") throw new Error("missing compaction message");
		const html = renderToStaticMarkup(<SystemMessage message={message} />);
		expect(html).toContain("text-warn");
		expect(html).not.toContain("Compaction failed: Nothing");
	});
	it.each(["threshold", "manual"] as const)(
		"shows the %s failure once, with bounded copyable plain text",
		async (reason) => {
			let state = reduceEvent(emptyTranscript(), { type: "compaction_start", reason });
			const id = state.messages[0]?.id;
			state = reduceEvent(state, {
				type: "compaction_end",
				reason,
				aborted: false,
				willRetry: false,
				result: undefined,
				errorMessage: `Compaction failed: <script>bad</script>${"x".repeat(5000)}`,
			});
			state = reduceEvent(state, { type: "agent_settled", aborted: false });
			expect(state.messages).toHaveLength(1);
			expect(state.messages[0]?.id).toBe(id);
			const host = document.createElement("div");
			document.body.append(host);
			const root = createRoot(host);
			const copy = vi.fn().mockResolvedValue(undefined);
			Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: copy } });
			await act(async () =>
				root.render(
					state.messages.map(
						(message) => message.kind === "system" && <SystemMessage key={message.id} message={message} />,
					),
				),
			);
			const details = host.querySelector("details");
			expect(details).not.toBeNull();
			expect(details?.querySelector(".text-err")).not.toBeNull();
			expect(details?.querySelector("summary")?.textContent).toContain("compaction.errorTitle");
			expect(details?.hasAttribute("open")).toBe(false);
			await act(async () => details?.querySelector("summary")?.click());
			expect(details?.hasAttribute("open")).toBe(true);
			const text = details?.querySelector("pre")?.textContent ?? "";
			expect(text).toContain("<script>bad</script>");
			expect(text.length).toBeLessThan(4200);
			expect(host.querySelector("script")).toBeNull();
			expect(host.textContent).not.toContain("error.action.retry");
			await act(async () => details?.querySelector("button")?.click());
			expect(copy).toHaveBeenCalledWith(text);
			expect(host.querySelector(".error-note-copied.on")).not.toBeNull();
			await act(async () => root.unmount());
		},
	);
});

// @vitest-environment happy-dom
import { emptyTranscript, type SessionBaseline } from "@percho/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
	getSessionHistoryPage: vi.fn(),
	getSessionNavigation: vi.fn(),
	getSessionBaseline: vi.fn(),
	markSessionHistoryReady: vi.fn(),
	prompt: vi.fn(),
}));
vi.mock("../../environment-api", () => ({ getExecutionApi: () => api }));
vi.mock("../../i18n", () => ({ useT: () => (key: string) => key }));
vi.mock("../../lib/use-edge-fade", () => ({ useEdgeFade: () => {} }));
vi.mock("./use-shown-working", () => ({ useShownWorking: () => false }));
vi.mock("./history-image/history-image-service", () => ({
	thumbnailService: () => ({ cancelView: () => {} }),
}));
vi.mock("./history-image/history-image-root", () => ({
	HistoryImageRootProvider: ({ children }: any) => children,
}));
vi.mock("../ui/DeferredDetails", async () => ({
	SessionViewContext: (await import("react")).createContext(null),
}));
vi.mock("./MessageItem", () => ({ MessageItem: ({ message }: any) => <div>{message.id}</div> }));
vi.mock("./MessageRail", () => ({ MessageRail: () => null }));
vi.mock("./SelectionToolbar", () => ({ SelectionToolbar: () => null }));
vi.mock("./RetryNote", () => ({ RetryNote: () => null }));
vi.mock("./MetaGroup", () => ({ MetaGroup: () => null }));
vi.mock("./SubagentRunCard", () => ({ SubagentRunCard: () => null }));
vi.mock("./TurnDiffChip", () => ({ TurnDiffChip: () => null }));
vi.mock("../../plugins/Slot", () => ({ Slot: () => null }));

import { clearSessionHistory } from "../../stores/session-history";
import { claimActivation } from "../../stores/session-navigation";
import { notifyConversationSend, sessionReadingPositions } from "../../stores/session-reading-position";
import { useSessionsStore } from "../../stores/sessions";
import { setSessionHistoryLoadError, useTranscriptStore } from "../../stores/transcript";
import { MessageList } from "./MessageList";

let host: HTMLDivElement;
let root: Root;
const history = {
	generation: "g",
	sourceVersion: "v",
	hydrationToken: "h",
	cursor: "c",
	hasOlder: true,
	pageEntries: 10,
	pageTurns: 4,
};
const session = { sessionId: "history", cwd: "/project", active: true, messageCount: 0, createdAt: 1 };
function button(label: string) {
	const found = [...host.querySelectorAll("button")].find((item) => item.textContent === label);
	if (!found) throw new Error(`Missing button ${label}`);
	return found;
}
beforeEach(async () => {
	sessionReadingPositions.delete("history");
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
	);
	vi.stubGlobal("matchMedia", () => ({ matches: true }));
	api.getSessionHistoryPage.mockReset();
	api.getSessionBaseline.mockReset();
	api.markSessionHistoryReady.mockResolvedValue(undefined);
	api.prompt.mockReset();
	api.getSessionNavigation.mockReset().mockResolvedValue(null);
	useSessionsStore.setState({
		activeSessionId: "history",
		sessions: [session],
	});
	useTranscriptStore.setState({
		bySession: { history: { ...emptyTranscript(), pendingPermissions: [], pendingDialogs: [], history } },
	});
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () => root.render(<MessageList />));
});
afterEach(async () => {
	await act(async () => root.unmount());
	clearSessionHistory("history");
	host.remove();
	vi.unstubAllGlobals();
});

it("reloads a failed baseline through the history entry point", async () => {
	await act(async () => {
		setSessionHistoryLoadError("history", new Error("baseline offline"));
	});
	expect(host.querySelector("[data-history-paging] pre")?.textContent).toBe("baseline offline");
	api.getSessionBaseline.mockRejectedValueOnce(new Error("still unavailable"));
	await act(async () => {
		button("message.historyReload").click();
	});
	expect(api.getSessionBaseline).toHaveBeenCalledWith({
		sessionId: "history",
		imageMode: "references",
		historyTurns: 4,
	});
	expect(api.prompt).not.toHaveBeenCalled();
});

it("keeps loading and empty history neutral", async () => {
	let resolve!: (value: any) => void;
	api.getSessionHistoryPage.mockReturnValueOnce(
		new Promise((done) => {
			resolve = done;
		}),
	);
	await act(async () => {
		button("message.historyLoadEarlier").click();
	});
	expect(button("message.historyLoading").disabled).toBe(true);
	expect(host.querySelector("[data-history-paging] details")).toBeNull();
	await act(async () => {
		resolve({ messages: [], history: { ...history, hasOlder: false, cursor: undefined } });
	});
	expect(host.querySelector("[data-history-paging]")).toBeNull();
});

const refreshedHistory = {
	...history,
	generation: "next",
	sourceVersion: "next-source",
	cursor: "next-cursor",
};
const refreshedBaseline = (): SessionBaseline => ({
	meta: session,
	sequence: 0,
	hydrationToken: history.hydrationToken,
	permissionMode: "default",
	transcript: { ...emptyTranscript(), history: refreshedHistory },
});

it("reloads a stale history cursor once and continues with the new cursor", async () => {
	api.getSessionBaseline.mockResolvedValueOnce(refreshedBaseline());
	api.getSessionHistoryPage
		.mockRejectedValueOnce(
			new Error(
				"Error invoking remote method 'history': Error: HISTORY_CURSOR_INVALID: source or open instance changed",
			),
		)
		.mockResolvedValueOnce({
			messages: [],
			history: { ...refreshedHistory, hasOlder: false, cursor: undefined },
		});
	await act(async () => button("message.historyLoadEarlier").click());
	expect(api.getSessionBaseline).toHaveBeenCalledTimes(1);
	expect(api.getSessionHistoryPage.mock.calls).toEqual([
		[{ sessionId: "history", cursor: "c" }],
		[{ sessionId: "history", cursor: "next-cursor" }],
	]);
	expect(host.querySelector("[data-history-paging]")).toBeNull();
});

it("shows the refreshed cursor's error instead of looping if it also becomes stale", async () => {
	api.getSessionBaseline.mockResolvedValueOnce(refreshedBaseline());
	api.getSessionHistoryPage.mockRejectedValue(
		new Error("HISTORY_CURSOR_INVALID: branch or page boundary changed"),
	);
	await act(async () => button("message.historyLoadEarlier").click());
	expect(api.getSessionBaseline).toHaveBeenCalledTimes(1);
	expect(api.getSessionHistoryPage).toHaveBeenCalledTimes(2);
	expect(host.querySelector("[data-history-paging] pre")?.textContent).toContain(
		"branch or page boundary changed",
	);
});

it("continues past a goal boundary omitted by the navigation index", async () => {
	const turn = (id: string) => ({
		kind: "user" as const,
		id,
		entryId: id,
		text: id,
		images: [],
		timestamp: 1,
	});
	const old = { ...turn("already-loaded"), entryId: undefined };
	const entryId = "raw-goal-entry";
	await act(async () => {
		const current = useTranscriptStore.getState().bySession.history;
		if (!current) throw new Error("Missing history fixture");
		useTranscriptStore.setState({
			bySession: {
				history: {
					...current,
					history: { ...history, firstEntryId: entryId },
					olderHistoryPages: 1,
					messages: [old],
				},
			},
		});
	});
	api.getSessionBaseline.mockResolvedValueOnce({
		...refreshedBaseline(),
		transcript: { ...emptyTranscript(), history: { ...refreshedHistory, firstEntryId: "tail" } },
	});
	api.getSessionHistoryPage
		.mockRejectedValueOnce(new Error("HISTORY_CURSOR_INVALID: source or open instance changed"))
		.mockResolvedValueOnce({
			messages: [old],
			history: { ...refreshedHistory, firstEntryId: entryId, cursor: "before-old" },
		})
		.mockResolvedValueOnce({
			messages: [turn("earlier")],
			history: { ...refreshedHistory, hasOlder: false, cursor: undefined },
		});
	await act(async () => button("message.historyLoadEarlier").click());
	expect(api.getSessionHistoryPage.mock.calls.map(([request]) => request.cursor)).toEqual([
		"c",
		"next-cursor",
		"before-old",
	]);
	expect(useTranscriptStore.getState().bySession.history?.messages.map((message) => message.id)).toEqual([
		"earlier",
		old.id,
	]);
});

it("keeps the displayed history and reports a failed automatic baseline load", async () => {
	api.getSessionBaseline.mockRejectedValueOnce(new Error("baseline offline"));
	api.getSessionHistoryPage.mockRejectedValueOnce(
		new Error("HISTORY_CURSOR_INVALID: source or open instance changed"),
	);
	await act(async () => button("message.historyLoadEarlier").click());
	expect(api.getSessionBaseline).toHaveBeenCalledTimes(1);
	expect(api.getSessionHistoryPage).toHaveBeenCalledTimes(1);
	expect(useTranscriptStore.getState().bySession.history?.history).toEqual(history);
	expect(host.querySelector("[data-history-paging] pre")?.textContent).toBe("baseline offline");
	api.getSessionBaseline.mockResolvedValueOnce(refreshedBaseline());
	api.getSessionHistoryPage.mockResolvedValueOnce({
		messages: [],
		history: { ...refreshedHistory, hasOlder: false, cursor: undefined },
	});
	await act(async () => button("message.historyLoadEarlier").click());
	expect(api.getSessionBaseline).toHaveBeenCalledTimes(2);
	expect(api.getSessionHistoryPage).toHaveBeenLastCalledWith({ sessionId: "history", cursor: "next-cursor" });
});

it.each([false, true])(
	"does not continue a page load after switching away (returns: %s)",
	async (returns) => {
		let finish!: (baseline: SessionBaseline) => void;
		api.getSessionBaseline.mockReturnValueOnce(
			new Promise<SessionBaseline>((resolve) => {
				finish = resolve;
			}),
		);
		api.getSessionHistoryPage.mockRejectedValueOnce(
			new Error("HISTORY_CURSOR_INVALID: source or open instance changed"),
		);
		await act(async () => button("message.historyLoadEarlier").click());
		expect(button("message.historyLoading").disabled).toBe(true);
		await act(async () => {
			claimActivation();
			useSessionsStore.setState({ activeSessionId: null });
			if (returns) {
				claimActivation();
				useSessionsStore.setState({ activeSessionId: "history" });
			}
			finish(refreshedBaseline());
		});
		expect(api.getSessionHistoryPage).toHaveBeenCalledExactlyOnceWith({ sessionId: "history", cursor: "c" });
	},
);

it("keeps the same recovery active while the user continues scrolling up", async () => {
	let finish!: (baseline: SessionBaseline) => void;
	api.getSessionBaseline.mockReturnValueOnce(
		new Promise<SessionBaseline>((resolve) => {
			finish = resolve;
		}),
	);
	api.getSessionHistoryPage
		.mockRejectedValueOnce(new Error("HISTORY_CURSOR_INVALID: source or open instance changed"))
		.mockResolvedValueOnce({
			messages: [],
			history: { ...refreshedHistory, hasOlder: false, cursor: undefined },
		});
	await act(async () => button("message.historyLoadEarlier").click());
	await act(async () => {
		host
			.querySelector(".chat-scrollbar")
			?.dispatchEvent(new WheelEvent("wheel", { deltaY: -1, bubbles: true }));
		finish(refreshedBaseline());
	});
	expect(api.getSessionBaseline).toHaveBeenCalledTimes(1);
	expect(api.getSessionHistoryPage).toHaveBeenLastCalledWith({ sessionId: "history", cursor: "next-cursor" });
});

it("keeps a newer follow intent and does not install an abandoned refresh", async () => {
	let finish!: (baseline: SessionBaseline) => void;
	api.getSessionBaseline.mockReturnValueOnce(
		new Promise<SessionBaseline>((resolve) => {
			finish = resolve;
		}),
	);
	api.getSessionHistoryPage.mockRejectedValueOnce(
		new Error("HISTORY_CURSOR_INVALID: source or open instance changed"),
	);
	await act(async () => button("message.historyLoadEarlier").click());
	await act(async () => {
		notifyConversationSend("history");
		finish(refreshedBaseline());
	});
	expect(useTranscriptStore.getState().bySession.history?.history).toEqual(history);
	expect(api.getSessionHistoryPage).toHaveBeenCalledTimes(1);
});

it("keeps oversized history intact and offers the original full-history load", async () => {
	api.getSessionHistoryPage.mockRejectedValueOnce(new Error("HISTORY_PAGE_TOO_LARGE: page limit"));
	await act(async () => {
		button("message.historyLoadEarlier").click();
	});
	const card = host.querySelector("[data-history-paging] details");
	expect(card?.querySelector("summary")?.textContent).toContain("message.historyTooLarge");
	expect(card?.querySelector(".error-note-hint")?.textContent).toBe("message.historyTooLargeHint");
	expect(useTranscriptStore.getState().bySession.history?.history).toEqual(history);
	api.getSessionBaseline.mockRejectedValueOnce(new Error("still unavailable"));
	await act(async () => {
		button("message.historyLoadFull").click();
	});
	expect(api.getSessionBaseline).toHaveBeenCalledWith({
		sessionId: "history",
		imageMode: "references",
		historyTurns: undefined,
	});
	expect(api.prompt).not.toHaveBeenCalled();
});

it("shows a failed history page as expandable detail and retries the original page", async () => {
	api.getSessionHistoryPage.mockRejectedValueOnce(new Error("disk offline"));
	await act(async () => {
		button("message.historyLoadEarlier").click();
	});
	const card = host.querySelector("[data-history-paging] details");
	expect(card).not.toBeNull();
	if (!card) throw new Error("Missing history error card");
	expect(card.querySelector("summary")?.textContent).toContain("message.historyLoadFailed");
	expect(card.querySelector("pre")?.textContent).toBe("disk offline");
	expect(card.hasAttribute("open")).toBe(false);
	await act(async () => {
		(card.querySelector("summary") as HTMLElement).click();
	});
	expect(card.hasAttribute("open")).toBe(true);
	api.getSessionHistoryPage.mockResolvedValueOnce({
		messages: [],
		history: { ...history, hasOlder: false, cursor: undefined },
	});
	await act(async () => {
		button("message.historyLoadEarlier").click();
	});
	expect(api.getSessionHistoryPage).toHaveBeenCalledTimes(2);
	expect(api.getSessionHistoryPage).toHaveBeenLastCalledWith({ sessionId: "history", cursor: "c" });
	expect(host.querySelector("[data-history-paging] details")).toBeNull();
	expect(api.prompt).not.toHaveBeenCalled();
});

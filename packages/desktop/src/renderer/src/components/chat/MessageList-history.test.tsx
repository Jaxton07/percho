// @vitest-environment happy-dom
import { emptyTranscript } from "@percho/shared";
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
vi.mock("../../stores/sessions", () => ({
	useSessionsStore: Object.assign(
		(select: any) => select({ activeSessionId: "history", sessions: [{ sessionId: "history" }] }),
		{ getState: () => ({ activeSessionId: "history", sessions: [{ sessionId: "history" }] }) },
	),
}));
vi.mock("../../stores/ui-preferences", () => ({
	useUiPreferencesStore: (select: any) =>
		select({ centerOrbEnabled: false, codeFontSize: 14, uiFontSize: 14 }),
}));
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
vi.mock("./CenterOrb", () => ({ CenterOrb: () => null }));
vi.mock("./RetryNote", () => ({ RetryNote: () => null }));
vi.mock("./MetaGroup", () => ({ MetaGroup: () => null }));
vi.mock("./SubagentRunCard", () => ({ SubagentRunCard: () => null }));
vi.mock("./TurnDiffChip", () => ({ TurnDiffChip: () => null }));
vi.mock("../../plugins/Slot", () => ({ Slot: () => null }));

import { clearSessionHistory } from "../../stores/session-history";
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
function button(label: string) {
	const found = [...host.querySelectorAll("button")].find((item) => item.textContent === label);
	if (!found) throw new Error(`Missing button ${label}`);
	return found;
}
beforeEach(async () => {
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
	api.prompt.mockReset();
	api.getSessionNavigation.mockResolvedValue(null);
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

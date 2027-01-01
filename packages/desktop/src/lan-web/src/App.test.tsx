// @vitest-environment happy-dom
import type { LanTranscriptHistory } from "@percho/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

let root: Root;
let container: HTMLDivElement;
const oldSession = {
	sessionId: "old",
	name: "Older conversation",
	cwd: "/test",
	active: false,
	modifiedAt: 1,
};
const history: LanTranscriptHistory = {
	sessionId: "old",
	messages: [
		{
			role: "user",
			text: "Saved while desktop was closed",
			timestamp: 1,
			thinking: "",
			tools: [],
			images: [],
		},
	],
	truncated: true,
};

class Stream extends EventTarget {
	static current: Stream;
	onopen?: () => void;
	onerror?: () => void;
	constructor() {
		super();
		Stream.current = this;
		void Promise.resolve().then(() => this.onopen?.());
	}
	close() {
		this.onopen = undefined;
	}
	frame(name: string, data: unknown) {
		this.dispatchEvent(new MessageEvent(name, { data: JSON.stringify(data) }));
	}
}

beforeEach(() => {
	vi.resetModules();
	vi.useFakeTimers();
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.stubGlobal("EventSource", Stream);
	window.history.replaceState(null, "", "/?t=fixture");
	sessionStorage.clear();
	localStorage.clear();
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
});

afterEach(async () => {
	await act(() => root.unmount());
	container.remove();
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

function mockLan(opts: { list?: (typeof oldSession)[]; status?: number } = {}) {
	vi.stubGlobal("fetch", async (path: string) => {
		const url = new URL(path, location.origin);
		if (url.pathname === "/api/snapshot") {
			if (opts.status) return new Response(null, { status: opts.status });
			return Response.json({
				list: opts.list ?? [oldSession],
				views: [],
				transcripts: [],
				remoteControl: false,
				snapshotSeq: 1,
			});
		}
		if (url.pathname === "/api/navigation")
			return Response.json({ projects: [{ id: "daily", kind: "daily", name: "Daily chat" }] });
		if (url.pathname === "/api/navigation/daily/sessions")
			return Response.json({
				sessions: [
					{ sessionId: oldSession.sessionId, projectId: "daily", name: oldSession.name, status: "idle" },
				],
			});
		if (url.pathname === "/api/sessions/old/transcript") return Response.json(history);
		throw new Error(`Unexpected LAN request: ${url.pathname}`);
	});
}

async function start() {
	const { App } = await import("./App");
	await act(() => root.render(<App />));
}

async function click(label: string) {
	const match = [...container.querySelectorAll("button")].find(
		(node) => node.getAttribute("aria-label") === label || node.textContent?.trim() === label,
	);
	expect(match, label).toBeDefined();
	await act(() => match?.click());
}

it("opens in a conversation and reads an unloaded history through the drawer", async () => {
	mockLan();
	await start();
	await act(() => vi.advanceTimersByTimeAsync(2000));
	expect(container.textContent).toContain("Percho");
	expect(container.querySelector("dialog[open]")).toBeNull();
	await click("Open session menu");
	expect(container.querySelector("dialog[open]")).not.toBeNull();
	const daily = container.querySelector("[aria-expanded].lan-nav-folder");
	if (daily?.getAttribute("aria-expanded") === "false") await click("Daily chat");
	await act(() => vi.advanceTimersByTimeAsync(100));
	await click("Older conversation");
	await act(() => vi.advanceTimersByTimeAsync(300));
	expect(container.querySelector("dialog[open]")).toBeNull();
	expect(container.textContent).toContain("Saved while desktop was closed");
	expect(container.textContent).toContain("Showing recent messages only");
	expect(container.querySelector("textarea")).toBeNull();
});

it("restores the selected history from the same tab even outside the snapshot's first page", async () => {
	mockLan({ list: [] });
	sessionStorage.setItem("percho-lan-selection", "old");
	await start();
	expect(container.textContent).toContain("Saved while desktop was closed");
});

it("does not expose the conversation when the access token is rejected", async () => {
	mockLan({ status: 401 });
	await start();
	expect(container.textContent).toContain("Invalid token");
	expect(container.textContent).not.toContain("Older conversation");
});

it("keeps the historical draft after an unknown receipt, pauses writes on disconnect, and never resends", async () => {
	sessionStorage.setItem("percho-lan-selection", "old");
	let sends = 0;
	let submissionId: string | undefined;
	let deliveryKnown = false;
	let remoteControl = true;
	let snapshotSeq = 1;
	vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
		const url = new URL(path, location.origin);
		if (url.pathname === "/api/snapshot")
			return Response.json({ list: [], views: [], transcripts: [], remoteControl, snapshotSeq });
		if (url.pathname === "/api/sessions/old/transcript")
			return Response.json({ ...history, canContinue: true });
		if (url.pathname === "/api/sessions/old/prompt") {
			const body = JSON.parse(String(init?.body));
			expect(body.text).toBe("Continue the original");
			submissionId = body.submissionId;
			sends++;
			throw new Error("response lost");
		}
		if (url.pathname === `/api/submissions/${submissionId}`)
			return deliveryKnown
				? Response.json({ state: "accepted", sessionId: "old", queued: false })
				: new Response(null, { status: 404 });
		throw new Error(`Unexpected LAN request: ${url.pathname}`);
	});
	await start();
	await act(() => vi.advanceTimersByTimeAsync(2000));
	const input = () => container.querySelector<HTMLTextAreaElement>(".composer-input")!;
	expect(input().placeholder).toBe("Continue this conversation…");
	await act(() => {
		Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
			input(),
			"Continue the original",
		);
		input().dispatchEvent(new Event("input", { bubbles: true }));
	});
	await click("Send");
	expect(sends).toBe(1);
	expect(input().value).toBe("Continue the original");
	expect(container.textContent).toContain("Send result unconfirmed");
	await act(() => Stream.current.onerror?.());
	expect(container.querySelector<HTMLButtonElement>(".receipt-check")?.disabled).toBe(true);
	await act(() => Stream.current.onopen?.());
	await act(() => vi.advanceTimersByTimeAsync(2000));
	deliveryKnown = true;
	await click("Check send result");
	expect(input().value).toBe("");
	await act(() => {
		remoteControl = false;
		snapshotSeq = 2;
		Stream.current.frame("control", { remoteControl, seq: snapshotSeq });
	});
	expect(container.querySelector(".composer-input")).toBeNull();
	expect(container.textContent).toContain("Saved while desktop was closed");
	await act(() => Stream.current.frame("access_revoked", null));
	expect(container.textContent).not.toContain("Saved while desktop was closed");
	expect(sends).toBe(1);
});

it("keeps the selected history during temporary failures, then removes its content, goal, and composer on confirmed loss", async () => {
	sessionStorage.setItem("percho-lan-selection", "old");
	let historyStatus = 200;
	vi.stubGlobal("fetch", async (path: string) => {
		const { pathname } = new URL(path, location.origin);
		if (pathname === "/api/snapshot")
			return Response.json({
				serverTime: Date.now(),
				list: [oldSession],
				views: [],
				transcripts: [],
				remoteControl: true,
				snapshotSeq: 1,
			});
		if (pathname === "/api/sessions/old/transcript")
			return historyStatus === 200
				? Response.json({
						...history,
						canContinue: true,
						goal: { id: "g1", status: "paused", elapsedMs: 100, canControl: false },
					})
				: new Response(null, { status: historyStatus });
		throw new Error(`Unexpected LAN request: ${pathname}`);
	});
	await start();
	await act(() => vi.advanceTimersByTimeAsync(2000));
	expect(container.querySelector(".lan-progress-stack")).not.toBeNull();
	expect(container.querySelector(".composer-input")).not.toBeNull();

	historyStatus = 503;
	await act(() => Stream.current.frame("list", { list: [], seq: 2 }));
	expect(container.textContent).toContain("Saved while desktop was closed");
	expect(container.textContent).toContain("Unable to load the conversation");
	expect(container.querySelector(".composer-input")).not.toBeNull();

	historyStatus = 404;
	await click("Retry");
	expect(container.textContent).toContain("This conversation is no longer available");
	expect(container.textContent).not.toContain("Saved while desktop was closed");
	expect(container.querySelector(".lan-progress-stack")).toBeNull();
	expect(container.querySelector(".composer-input")).toBeNull();
});

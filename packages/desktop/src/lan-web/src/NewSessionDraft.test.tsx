// @vitest-environment happy-dom
import type { LanNavigationProject, LanSubmissionReceipt } from "@percho/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

let root: Root;
let container: HTMLDivElement;
const first = { id: "empty-a", kind: "project", name: "Manual project", ordinal: 1 } as const;
const second = { id: "empty-b", kind: "project", name: "Manual project", ordinal: 2 } as const;
const daily = { id: "daily", kind: "daily", name: "Daily chat" } as const;

class Stream extends EventTarget {
	onopen?: () => void;
	constructor() {
		super();
		void Promise.resolve().then(() => this.onopen?.());
	}
	close() {}
}

beforeEach(() => {
	vi.resetModules();
	vi.useFakeTimers();
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.stubGlobal("EventSource", Stream);
	window.history.replaceState(null, "", "/?t=fixture");
	localStorage.clear();
	sessionStorage.clear();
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

interface Post {
	projectId: string;
	text: string;
	submissionId: string;
	draftId: string;
}
function mockLan(
	opts: {
		projects?: LanNavigationProject[];
		remoteControl?: boolean;
		originalProject?: string;
		post?: (post: Post) => Response | Promise<Response>;
		receipt?: (id: string) => Response;
	} = {},
) {
	const requests: Post[] = [];
	const checks: string[] = [];
	vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
		const url = new URL(path, location.origin);
		if (url.pathname === "/api/snapshot")
			return Response.json({
				list: [],
				views: [],
				transcripts: [],
				remoteControl: opts.remoteControl ?? true,
				snapshotSeq: 1,
			});
		if (url.pathname === "/api/navigation")
			return Response.json({ projects: opts.projects ?? [daily, first, second] });
		if (url.pathname === "/api/navigation/session") {
			expect(url.searchParams.get("sessionId")).toBe("original");
			return Response.json({ projectId: opts.originalProject ?? null });
		}
		const prompt = /^\/api\/projects\/([^/]+)\/prompt$/.exec(url.pathname);
		if (prompt) {
			expect(init?.method).toBe("POST");
			const post: Post = { projectId: prompt[1], ...JSON.parse(String(init?.body)) };
			requests.push(post);
			return opts.post?.(post) ?? accepted();
		}
		if (url.pathname.startsWith("/api/submissions/")) {
			const id = url.pathname.split("/").pop()!;
			checks.push(id);
			return opts.receipt?.(id) ?? new Response(null, { status: 404 });
		}
		const transcript = /^\/api\/sessions\/([^/]+)\/transcript$/.exec(url.pathname);
		if (transcript)
			return Response.json({
				sessionId: transcript[1],
				truncated: false,
				messages: [
					{ role: "assistant", text: "First reply", timestamp: 1, thinking: "", tools: [], images: [] },
				],
			});
		throw new Error(`Unexpected LAN request: ${url.pathname}`);
	});
	return { requests, checks };
}

function accepted() {
	return Response.json({
		state: "accepted",
		sessionId: "created",
		queued: false,
	} satisfies LanSubmissionReceipt);
}

async function start() {
	const { App } = await import("./App");
	await act(() => root.render(<App />));
	await act(() => vi.advanceTimersByTimeAsync(300));
}
const button = (name: string) =>
	container.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`) ??
	[...container.querySelectorAll("button")].find((node) => node.textContent === name)!;
const picker = () =>
	container.querySelector<HTMLSelectElement>("select[aria-label='Project for new session']")!;
const input = () => container.querySelector<HTMLTextAreaElement>("textarea")!;
const click = (name: string) => act(() => button(name).click());
async function type(text: string) {
	await act(() => {
		const node = input();
		Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(node, text);
		node.dispatchEvent(new Event("input", { bubbles: true }));
	});
}
async function pick(projectId: string) {
	await act(() => {
		picker().value = projectId;
		picker().dispatchEvent(new Event("change", { bubbles: true }));
	});
}

it("uses the original session's verified project and retains separate drafts without creating anything", async () => {
	const { requests } = mockLan({ originalProject: second.id });
	sessionStorage.setItem("percho-lan-selection", "original");
	await start();
	await click("New session");
	expect(picker().value).toBe(second.id);
	expect(sessionStorage.getItem("percho-lan-selection")).toBe("original");
	expect([...picker().options].map((option) => option.text)).toEqual([
		"Choose a project",
		"Daily chat",
		"Manual project (1)",
		"Manual project (2)",
	]);
	await type("For B");
	await click("New session");
	expect(input().value).toBe("For B");
	await pick(first.id);
	await type("For A");
	await pick(second.id);
	expect(input().value).toBe("For B");
	await pick(first.id);
	expect(input().value).toBe("For A");
	expect(requests).toEqual([]);
});

it("does not choose an arbitrary project when daily chat and the session's project are unavailable", async () => {
	mockLan({ projects: [first] });
	await start();
	await click("New session");
	expect(picker().value).toBe("");
	expect(button("Send").disabled).toBe(true);
});

it("falls back to daily chat when the original project is visible but disallows new sessions", async () => {
	const readOnly = { ...first, canCreate: false };
	mockLan({ projects: [daily, readOnly, second], originalProject: readOnly.id });
	sessionStorage.setItem("percho-lan-selection", "original");
	await start();
	await click("New session");
	expect(picker().value).toBe(daily.id);
	expect([...picker().options].map((option) => option.value)).not.toContain(readOnly.id);
});

it("does not expose the draft or input in observation mode", async () => {
	mockLan({ remoteControl: false });
	await start();
	expect(button("New session")).toBeUndefined();
	expect(input()).toBeNull();
});

it("submits only once and never lets a late acceptance replace another project's draft", async () => {
	let release!: (response: Response) => void;
	const { requests } = mockLan({
		post: () =>
			new Promise((resolve) => {
				release = resolve;
			}),
	});
	await start();
	await click("New session");
	expect(picker().value).toBe(daily.id);
	await pick(first.id);
	await type("First message");
	await act(() => {
		input().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true }));
		input().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true }));
	});
	expect(requests).toHaveLength(0);
	await act(() => {
		button("Send").click();
		button("Send").click();
	});
	expect(requests).toHaveLength(1);
	await pick(second.id);
	await type("Do not replace");
	input().focus();
	await act(() => release(accepted()));
	expect(picker().value).toBe(second.id);
	expect(input().value).toBe("Do not replace");
	expect(document.activeElement).toBe(input());
	await pick(first.id);
	expect(input().value).toBe("");
	await type("Another draft for A");
	await click("Send");
	expect(requests[1]!.draftId).not.toBe(requests[0]!.draftId);
	await act(() => release(accepted()));
	expect(picker()).toBeNull();
	expect(sessionStorage.getItem("percho-lan-selection")).toBe("created");
	expect(container.textContent?.match(/First reply/g)).toHaveLength(1);
});

it("keeps an unknown write locked and only reconciles the same submission", async () => {
	let receiptReady = false;
	const { requests, checks } = mockLan({
		post: () => {
			throw new Error("lost response");
		},
		receipt: () => (receiptReady ? accepted() : new Response(null, { status: 404 })),
	});
	await start();
	await click("New session");
	await pick(first.id);
	await type("Keep until confirmed");
	await click("Send");
	expect(container.textContent).toContain("Send result unconfirmed");
	expect(input().readOnly).toBe(true);
	await click("Send");
	await click("Check send result");
	expect(input().value).toBe("Keep until confirmed");
	expect(requests).toHaveLength(1);
	const submissionId = requests[0]!.submissionId;
	expect(checks).toEqual([submissionId, submissionId]);
	receiptReady = true;
	await click("Check send result");
	expect(requests).toHaveLength(1);
	expect(checks.at(-1)).toBe(submissionId);
	expect(container.textContent).toContain("First reply");
});

it("keeps the same draft after trust and directory rejection, even if the user edits before retrying", async () => {
	let failure = "project trust required";
	const { requests } = mockLan({
		post: () =>
			Response.json({ state: "rejected", error: failure } satisfies LanSubmissionReceipt, { status: 403 }),
	});
	await start();
	await click("New session");
	await pick(first.id);
	await type("Still my draft");
	await click("Send");
	expect(input().value).toBe("Still my draft");
	expect(container.textContent).toContain("Trust this project on the desktop");
	failure = "project not found";
	await click("Send");
	expect(requests[1]).toEqual(requests[0]);
	expect(container.textContent).toContain("This project is no longer available");
	await type("Edited before retry");
	await click("Send");
	expect(input().value).toBe("Edited before retry");
	expect(requests[2]!.draftId).toBe(requests[0]!.draftId);
	expect(requests[2]!.submissionId).not.toBe(requests[0]!.submissionId);
	expect(requests.every(({ projectId }) => projectId === first.id)).toBe(true);
});

// @vitest-environment happy-dom
import { emptyTranscript, type LanSubagentInspection } from "@percho/shared";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

it("waits for a verified baseline, keeps only the child interactive, reconnects, and restores the focused row", async () => {
	vi.useFakeTimers();
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	window.history.replaceState(null, "", "/?t=fixture");
	sessionStorage.setItem("percho-lan-selection", "parent");
	class Stream extends EventTarget {
		onopen?: () => void;
		constructor() {
			super();
			void Promise.resolve().then(() => this.onopen?.());
		}
		close() {}
	}
	vi.stubGlobal("EventSource", Stream);
	const parent = {
		...emptyTranscript(),
		messages: [
			{
				kind: "subagent",
				id: "s1",
				timestamp: 1,
				runs: [
					{ key: "a", status: "running", shortId: "A1", title: "Child task", agent: "worker" },
					{ key: "b", status: "queued", shortId: "A2", title: "Queued sibling", agent: "worker" },
				],
			},
		],
	};
	const ref = "f".repeat(64);
	let attempt = 0;
	let pipe: ReadableStreamDefaultController<Uint8Array> | undefined;
	const write = (text: string, status: LanSubagentInspection["status"]) =>
		pipe?.enqueue(
			new TextEncoder().encode(
				`event: inspection\ndata: ${JSON.stringify({
					ref,
					status,
					truncated: false,
					state: {
						...emptyTranscript(),
						messages: [{ kind: "assistant", timestamp: 2, id: "child", text, thinking: "", tools: [] }],
					},
				})}\n\n`,
			),
		);
	vi.stubGlobal("fetch", async (path: string) => {
		const { pathname } = new URL(path, location.origin);
		if (pathname === "/api/snapshot")
			return Response.json({
				list: [{ sessionId: "parent", name: "Parent" }],
				views: [],
				transcripts: [{ sessionId: "parent", state: parent }],
				snapshotSeq: 1,
				remoteControl: true,
			});
		if (pathname === "/api/sessions/parent/subagents")
			return Response.json({ refs: [{ shortId: "A1", ref }] });
		if (pathname === `/api/sessions/parent/subagents/A1/${ref}/stream`) {
			if (++attempt === 1) return new Response(null, { status: 503 });
			return new Response(
				new ReadableStream<Uint8Array>({
					start(controller) {
						pipe = controller;
					},
				}),
			);
		}
		throw new Error(`Unexpected ${pathname}`);
	});
	const el = document.createElement("div");
	document.body.append(el);
	const root = createRoot(el);
	try {
		const { App } = await import("../App");
		await act(() => root.render(<App />));
		await act(() => vi.advanceTimersByTimeAsync(300));
		const row = el.querySelector<HTMLButtonElement>('button[data-lan-subagent="A1"]')!;
		expect(row, el.textContent ?? "").not.toBeNull();
		expect(row.textContent).toContain("Child task");
		expect(el.querySelector('button[data-lan-subagent="A2"]')).toBeNull();
		await act(() => row.click());
		expect(el.querySelector(".lan-inspection-page")).toBeNull();
		expect(el.querySelector(".lan-inspection-feedback")?.textContent).toContain("Try again");
		await act(() => row.click());
		expect(el.querySelector(".lan-inspection-page")).toBeNull();
		await act(() => write("Initial child message", "running"));
		const page = el.querySelector(".lan-inspection-page")!;
		expect(page.textContent).toContain("Initial child message");
		expect(page.textContent).toContain("cannot be continued");
		expect(page.querySelector("textarea, input, button")).toBeNull();
		expect(row.closest("[inert]")).not.toBeNull();
		expect(document.activeElement?.id).toBe("lan-inspection-title");
		await act(() => pipe?.close());
		expect(page.textContent).toContain("Initial child message");
		expect(page.textContent).toContain("Reconnecting");
		await act(() => vi.advanceTimersByTimeAsync(1500));
		expect(attempt).toBe(3);
		await act(() => write("Final child message", "done"));
		expect(page.textContent).toContain("Final child message");
		expect(page.textContent).not.toContain("Initial child message");
		await act(() =>
			el.querySelector<HTMLButtonElement>('button[aria-label="Back to parent conversation"]')!.click(),
		);
		expect(el.querySelector(".lan-inspection-page")).toBeNull();
		expect(document.activeElement).toBe(row);
	} finally {
		await act(() => root.unmount());
		el.remove();
		sessionStorage.clear();
		vi.unstubAllGlobals();
		vi.useRealTimers();
	}
});

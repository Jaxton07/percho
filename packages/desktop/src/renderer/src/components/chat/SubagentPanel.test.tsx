// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vitest";

vi.mock("../../i18n", () => ({ useT: () => (key: string) => key }));
vi.mock("../../stores/sessions", () => ({ useSessionsStore: () => () => {} }));
vi.mock("../../lib/use-edge-fade", () => ({ useEdgeFade: () => {} }));

import { SubagentPanel } from "./SubagentPanel";

test("animates the white header avatar even while collapsed and stops when all workers finish", () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.spyOn(Math, "random").mockReturnValue(0.2);
	vi.spyOn(document, "hidden", "get").mockReturnValue(false);
	const frames = new Map<number, FrameRequestCallback>();
	let nextId = 0;
	vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
		frames.set(++nextId, cb);
		return nextId;
	});
	vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
	vi.stubGlobal(
		"IntersectionObserver",
		class {
			constructor(private callback: (entries: { isIntersecting: boolean }[]) => void) {}
			observe() {
				this.callback([{ isIntersecting: true }]);
			}
			disconnect() {}
		},
	);
	const node = document.createElement("div");
	document.body.append(node);
	const root = createRoot(node);
	const headerPaths = () =>
		[...node.querySelectorAll("button[aria-expanded] path")].map((path) => path.getAttribute("d"));
	const tick = (time: number) => {
		const callbacks = [...frames.values()];
		frames.clear();
		for (const cb of callbacks) cb(time);
	};
	try {
		act(() => root.render(<SubagentPanel runs={[{ shortId: "A1", agent: "worker", status: "waiting" }]} />));
		expect(node.querySelector("button[aria-expanded]")?.getAttribute("aria-expanded")).toBe("false");
		const resting = headerPaths();
		tick(0);
		tick(200);
		expect(headerPaths()).not.toEqual(resting);
		act(() => node.querySelector<HTMLButtonElement>("button[aria-expanded]")?.click());
		const expanded = headerPaths();
		tick(400);
		expect(headerPaths()).not.toEqual(expanded);
		act(() => root.render(<SubagentPanel runs={[{ shortId: "A1", agent: "worker", status: "done" }]} />));
		expect(headerPaths()).toEqual(resting);
		expect(frames.size).toBe(0);
	} finally {
		act(() => root.unmount());
		node.remove();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	}
});

test("removes the header arrow but keeps click, keyboard collapse and focus restoration", () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const node = document.createElement("div");
	document.body.append(node);
	const root = createRoot(node);
	try {
		act(() =>
			root.render(
				<SubagentPanel runs={[{ shortId: "A1", agent: "worker", title: "Avatar check", status: "done" }]} />,
			),
		);
		const header = node.querySelector<HTMLButtonElement>("button[aria-expanded]");
		expect(header?.querySelectorAll("svg")).toHaveLength(1);
		expect(header?.getAttribute("aria-expanded")).toBe("false");
		act(() => header?.click());
		expect(header?.getAttribute("aria-expanded")).toBe("true");
		expect(node.querySelector("[data-subagent-avatar]")).not.toBeNull();
		act(() =>
			node
				.querySelector("fieldset")
				?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
		);
		expect(header?.getAttribute("aria-expanded")).toBe("false");
		expect(document.activeElement).toBe(header);
	} finally {
		act(() => root.unmount());
		node.remove();
		vi.unstubAllGlobals();
	}
});

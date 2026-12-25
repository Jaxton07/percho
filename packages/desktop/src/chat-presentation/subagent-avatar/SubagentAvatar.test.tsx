// @vitest-environment happy-dom
import type { SubagentRunUi } from "@percho/shared";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RESTING_EYES } from "./motion";
import { SubagentAvatar } from "./SubagentAvatar";

let node: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let intersection: (entries: { isIntersecting: boolean }[]) => void;
let media: EventTarget & { matches: boolean };
let hidden = false;
let nextId = 0;
const frames = new Map<number, FrameRequestCallback>();
const disconnect = vi.fn();

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.spyOn(Math, "random").mockReturnValue(0.2);
	vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
	hidden = false;
	frames.clear();
	disconnect.mockClear();
	media = Object.assign(new EventTarget(), { matches: false });
	vi.spyOn(window, "matchMedia").mockReturnValue(media as MediaQueryList);
	vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
		frames.set(++nextId, cb);
		return nextId;
	});
	vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
	vi.stubGlobal(
		"IntersectionObserver",
		class {
			constructor(callback: typeof intersection) {
				intersection = callback;
			}
			observe() {}
			disconnect = disconnect;
		},
	);
	node = document.createElement("div");
	document.body.append(node);
	root = createRoot(node);
});

afterEach(() => {
	act(() => root.unmount());
	node.remove();
	expect(frames.size).toBe(0);
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

function render(status: SubagentRunUi["status"], identity = "A1") {
	act(() => root.render(<SubagentAvatar identity={identity} status={status} />));
}
function tick(time: number) {
	const pending = [...frames.values()];
	frames.clear();
	for (const callback of pending) callback(time);
}
function paths() {
	return [...node.querySelectorAll("path")].map((path) => path.getAttribute("d"));
}

it.each(["done", "error", "aborted", "interrupted"] as const)(
	"%s settles looking up-right and releases animation resources",
	(status) => {
		render("running");
		expect(frames.size).toBe(0);
		intersection([{ isIntersecting: true }]);
		tick(0);
		tick(100);
		expect(paths()).not.toEqual(RESTING_EYES);
		render(status);
		expect(paths()).toEqual(RESTING_EYES);
		expect(frames.size).toBe(0);
		expect(disconnect).toHaveBeenCalledOnce();
		render("running");
		intersection([{ isIntersecting: true }]);
		tick(200);
		tick(300);
		expect(paths()).not.toEqual(RESTING_EYES);
	},
);

it("pauses offscreen and while hidden, stays active when only unfocused, and honors motion preference changes", () => {
	render("running");
	intersection([{ isIntersecting: true }]);
	tick(0);
	tick(100);
	const previous = paths();
	intersection([{ isIntersecting: false }]);
	expect(frames.size).toBe(0);
	expect(paths()).toEqual(previous);
	intersection([{ isIntersecting: true }]);
	window.dispatchEvent(new Event("blur"));
	expect(frames.size).toBe(1);
	hidden = true;
	document.dispatchEvent(new Event("visibilitychange"));
	expect(frames.size).toBe(0);
	hidden = false;
	document.dispatchEvent(new Event("visibilitychange"));
	expect(frames.size).toBe(1);
	media.matches = true;
	media.dispatchEvent(new Event("change"));
	expect(frames.size).toBe(0);
	expect(paths()).toEqual(RESTING_EYES);
	media.matches = false;
	media.dispatchEvent(new Event("change"));
	expect(frames.size).toBe(1);
});

it("uses the same theme-aware monochrome colors for every worker and status", () => {
	for (let i = 1; i <= 6; i++) {
		for (const status of ["running", "done", "error"] as const) {
			render(status, `A${i}`);
			expect(node.querySelector("circle")?.getAttribute("fill")).toBe("var(--color-subagent-avatar)");
			expect(node.querySelector("g")?.getAttribute("fill")).toBe("var(--color-subagent-eyes)");
		}
	}
});

it("keeps redundant avatars decorative, and exposes an image name when supplied", () => {
	render("done");
	expect(node.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
	act(() => root.render(<SubagentAvatar identity="A1" status="done" label="Completed helper" />));
	expect(node.querySelector('svg[role="img"]')?.getAttribute("aria-label")).toBe("Completed helper");
	expect(node.querySelector("svg")?.hasAttribute("aria-hidden")).toBe(false);
});

it("uses the same monochrome avatar at a smaller size for the panel header", () => {
	render("done");
	expect(node.querySelector("svg")?.getAttribute("width")).toBe("18");
	act(() => root.render(<SubagentAvatar identity="subagent-panel" status="done" size={16} />));
	expect(node.querySelector("circle")?.getAttribute("fill")).toBe("var(--color-subagent-avatar)");
	expect(node.querySelector("g")?.getAttribute("fill")).toBe("var(--color-subagent-eyes)");
	expect(node.querySelector("svg")?.getAttribute("width")).toBe("16");
	expect(paths()).toEqual(RESTING_EYES);
	expect(frames.size).toBe(0);
});

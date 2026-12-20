// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import type { PendingAction, PendingItem } from "../../lib/pending-actions";
import { useToastsStore } from "../../stores/toasts";
import { PendingActionsStack } from "./PendingActionsStack";

const action = (
	id: string,
	label: string,
	tone: PendingAction["tone"] = "neutral",
	run?: () => Promise<void>,
): PendingAction => ({
	id,
	label,
	tone,
	run: run ?? (async () => {}),
});

const item = (id: string, overrides: Partial<PendingItem> = {}): PendingItem => ({
	id,
	glyph: "approval",
	tone: "warning",
	source: `会话 · ${id}`,
	title: "需要你批准一次操作",
	detail: { kind: "text", text: "命令内容" },
	createdAt: Date.now() - 120_000,
	actions: [action("deny", "拒绝"), action("allow", "允许一次", "primary")],
	...overrides,
});

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	useI18nStore.setState({ language: "zh" });
	useToastsStore.setState({ toasts: [], overflowCount: 0 });
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});
afterEach(async () => {
	await act(() => root.unmount());
	host.remove();
	vi.useRealTimers();
	vi.unstubAllGlobals();
	useToastsStore.setState({ toasts: [], overflowCount: 0 });
});

const buttons = () => [...host.querySelectorAll<HTMLButtonElement>("button")];
const button = (text: string) => {
	const found = buttons().find((entry) => entry.textContent?.includes(text));
	if (!found) throw new Error(`button not found: ${text}`);
	return found;
};
const cards = () => [...host.querySelectorAll<HTMLElement>("[data-pending-item]")];

it("renders nothing without pending items", async () => {
	await act(() => root.render(<PendingActionsStack items={[]} onOpen={vi.fn()} />));
	expect(host.innerHTML).toBe("");
});

it("caps the visual stack at three layers and expands/collapses all items", async () => {
	const items = [item("a"), item("b"), item("c"), item("d")];
	await act(() => root.render(<PendingActionsStack items={items} onOpen={vi.fn()} />));
	expect(cards()).toHaveLength(1);
	expect(host.querySelectorAll('li[aria-hidden="true"]')).toHaveLength(2);
	const more = button("还有 3 项待处理 · 展开");
	expect(more.getAttribute("aria-expanded")).toBe("false");
	await act(async () => more.click());
	expect(cards()).toHaveLength(4);
	expect(cards().map((card) => card.dataset.pendingItem)).toEqual(["a", "b", "c", "d"]);
	const collapse = button("收起待处理列表");
	expect(collapse.getAttribute("aria-expanded")).toBe("true");
	await act(async () => collapse.click());
	expect(cards()).toHaveLength(1);
});

it("opens from the card surface or the explicit button, while quick actions stay separate", async () => {
	const onOpen = vi.fn();
	const run = vi.fn(async () => {});
	const only = item("a", { actions: [action("allow", "允许一次", "primary", run)] });
	await act(() => root.render(<PendingActionsStack items={[only]} onOpen={onOpen} />));
	await act(async () => cards()[0]?.click());
	expect(onOpen).toHaveBeenCalledTimes(1);
	await act(async () => button("去会话").click());
	expect(onOpen).toHaveBeenCalledTimes(2);
	await act(async () => button("允许一次").click());
	expect(run).toHaveBeenCalledTimes(1);
	expect(onOpen).toHaveBeenCalledTimes(2);
});

it("shows a busy state, prevents duplicate actions, and restores on failure with a toast", async () => {
	let reject!: (error: Error) => void;
	const pending = new Promise<void>((_, fail) => (reject = fail));
	const only = item("a", {
		actions: [action("allow", "允许一次", "primary", () => pending), action("deny", "拒绝")],
	});
	await act(() => root.render(<PendingActionsStack items={[only]} onOpen={vi.fn()} />));
	const allow = button("允许一次");
	await act(async () => allow.click());
	expect(allow.textContent).toContain("处理中…");
	expect(allow.disabled).toBe(true);
	expect(button("拒绝").disabled).toBe(true);
	expect(button("去会话").disabled).toBe(false);
	await act(async () => {
		allow.click();
		reject(new Error("backend failure"));
		await pending.catch(() => {});
	});
	expect(host.textContent).not.toContain("处理中…");
	expect(button("允许一次").disabled).toBe(false);
	expect(useToastsStore.getState().toasts[0]).toMatchObject({
		severity: "warning",
		titleKey: "interaction.responseFailed",
		detail: "backend failure",
	});
});

it("replaces quick actions with a visible reason when unavailable", async () => {
	const only = item("a", { unavailableReason: "等待远端连接" });
	await act(() => root.render(<PendingActionsStack items={[only]} onOpen={vi.fn()} />));
	expect(host.textContent).toContain("等待远端连接");
	expect(buttons().map((entry) => entry.textContent)).toEqual(["去会话"]);
});

it("keeps focus on the toggle control while expanding and collapsing", async () => {
	await act(() => root.render(<PendingActionsStack items={[item("a"), item("b")]} onOpen={vi.fn()} />));
	const expand = button("还有 1 项待处理 · 展开");
	await act(() => expand.focus());
	await act(async () => expand.click());
	const collapse = button("收起待处理列表");
	expect(document.activeElement).toBe(collapse);
	await act(async () => collapse.click());
	expect(document.activeElement).toBe(button("还有 1 项待处理 · 展开"));
});

it("auto-collapses when only one item remains and keeps focus when a new item arrives", async () => {
	const first = item("a");
	const second = item("b");
	await act(() => root.render(<PendingActionsStack items={[first, second]} onOpen={vi.fn()} />));
	await act(async () => button("还有 1 项待处理 · 展开").click());
	expect(cards()).toHaveLength(2);
	await act(() => root.render(<PendingActionsStack items={[second]} onOpen={vi.fn()} />));
	expect(cards()).toHaveLength(1);
	expect(host.textContent).not.toContain("收起待处理列表");
	expect(host.textContent).not.toContain("还有 1 项");

	const open = button("去会话");
	await act(() => open.focus());
	await act(() => root.render(<PendingActionsStack items={[item("c"), second]} onOpen={vi.fn()} />));
	expect(document.activeElement).toBe(button("去会话"));
	expect(open.isConnected).toBe(false);
});

it("moves focus to the next card when the focused card is resolved and keeps focus on updates", async () => {
	const first = item("a");
	const second = item("b");
	await act(() => root.render(<PendingActionsStack items={[first, second]} onOpen={vi.fn()} />));
	const open = buttons().filter((entry) => entry.textContent === "去会话");
	expect(open).toHaveLength(1); // collapsed: only top card is interactive
	await act(() => open[0]?.focus());
	// expand so both cards exist, then resolve the focused first card
	await act(async () => button("还有 1 项待处理 · 展开").click());
	const expandedOpen = buttons().filter((entry) => entry.textContent === "去会话");
	expect(expandedOpen).toHaveLength(2);
	await act(() => expandedOpen[0]?.focus());
	await act(() => root.render(<PendingActionsStack items={[second]} onOpen={vi.fn()} />));
	expect(document.activeElement).toBe(buttons().find((entry) => entry.textContent === "去会话"));
});

it("updates the relative waiting time once per minute", async () => {
	const base = 1_000_000;
	vi.useFakeTimers({ now: base });
	await act(() =>
		root.render(<PendingActionsStack items={[item("a", { createdAt: base - 61_000 })]} onOpen={vi.fn()} />),
	);
	expect(host.textContent).toContain("1 分钟前");
	await act(async () => {
		vi.advanceTimersByTime(60_000);
	});
	expect(host.textContent).toContain("2 分钟前");
});

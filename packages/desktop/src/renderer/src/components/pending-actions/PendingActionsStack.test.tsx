// @vitest-environment happy-dom
import { Window as HappyWindow } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import type { PendingAction, PendingItem } from "../../lib/pending-actions";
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
let popup: HappyWindow;
let popupDocument: Document;
let desktop: Parameters<typeof PendingActionsStack>[0]["desktop"];
const layout = vi.fn();
const restore = vi.fn(async () => true);
const onOpen = vi.fn();
const dragStart = vi.fn();
const dragMove = vi.fn();
const dragEnd = vi.fn();
const dragCancel = vi.fn();

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	useI18nStore.setState({ language: "zh" });
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	popup = new HappyWindow({ url: "about:blank" });
	popupDocument = popup.document as unknown as Document;
	const mount = popupDocument.createElement("div");
	popupDocument.body.append(mount);
	layout.mockClear();
	restore.mockReset().mockResolvedValue(true);
	onOpen.mockClear();
	dragStart.mockClear();
	dragMove.mockClear();
	dragEnd.mockClear();
	dragCancel.mockClear();
	desktop = { mount, layout, restore, dragStart, dragMove, dragEnd, dragCancel };
});

afterEach(async () => {
	await act(() => root.unmount());
	host.remove();
	await popup.close();
	vi.restoreAllMocks();
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

const render = async (items: PendingItem[]) =>
	act(() => root.render(<PendingActionsStack items={items} onOpen={onOpen} desktop={desktop} />));
const button = (text: string) => {
	const found = [...popupDocument.querySelectorAll("button")].find((entry) => entry.textContent === text);
	if (!found) throw new Error(`popup button not found: ${text}`);
	return found;
};
const disclosure = () => popupDocument.querySelector('[data-pending-disclosure="desktop"]');
const toggle = () => {
	const found = disclosure()?.querySelector<HTMLButtonElement>("button[aria-expanded]");
	if (!found) throw new Error("popup disclosure button not found");
	return found;
};
const cards = () => [...popupDocument.querySelectorAll<HTMLElement>("[data-pending-item]")];
const openButton = (id: string) => {
	const found = popupDocument.querySelector<HTMLButtonElement>(`[data-pending-open="${id}"]`);
	if (!found) throw new Error(`popup open button not found: ${id}`);
	return found;
};
const clickToggle = async () => act(() => toggle().click());
const pointer = (
	target: Element,
	type: string,
	init: ConstructorParameters<HappyWindow["PointerEvent"]>[1] = {},
) =>
	act(() => {
		target.dispatchEvent(
			new popup.PointerEvent(type, {
				bubbles: true,
				pointerId: 1,
				isPrimary: true,
				screenX: 100,
				screenY: 200,
				...init,
			}) as unknown as Event,
		);
	});
const pointerClick = (target: Element) =>
	act(async () => {
		target.dispatchEvent(
			new popup.MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }) as unknown as Event,
		);
	});

it("keeps a short click and keyboard activation, but moves on a primary capsule drag without toggling", async () => {
	await render([item("a")]);
	const capsule = toggle();
	capsule.setPointerCapture = vi.fn();

	await pointer(capsule, "pointerdown", { button: 2 });
	await pointer(capsule, "pointermove", { screenX: 140 });
	await pointer(capsule, "pointerup", { button: 2 });
	await pointer(capsule, "pointerdown", { isPrimary: false });
	await pointer(capsule, "pointermove", { screenX: 140 });
	await pointer(capsule, "pointerup");
	expect(capsule.setPointerCapture).not.toHaveBeenCalled();

	await pointer(capsule, "pointerdown");
	await pointer(capsule, "pointermove", { screenX: 104, clientX: 40 });
	await pointer(capsule, "pointerup", { screenX: 104 });
	await pointerClick(capsule);
	expect(dragStart).not.toHaveBeenCalled();
	expect(dragMove).not.toHaveBeenCalled();
	expect(dragEnd).not.toHaveBeenCalled();
	expect(capsule.getAttribute("aria-expanded")).toBe("true");

	await pointer(capsule, "pointerdown", { screenX: -100.4, pointerId: 2 });
	await pointer(capsule, "pointermove", { screenX: -80 }); // another pointer must not take over
	await pointer(popupDocument.body, "pointermove", { screenX: -97.4, screenY: 204, pointerId: 2 });
	await pointer(popupDocument.body, "pointermove", { screenX: -80, screenY: 205, pointerId: 2 });
	await pointer(popupDocument.body, "pointerup", { screenX: -79.6, screenY: 206, pointerId: 2 });
	await pointer(capsule, "lostpointercapture", { pointerId: 2 });
	await pointerClick(capsule);
	expect(capsule.setPointerCapture).toHaveBeenNthCalledWith(2, 2);
	expect(dragStart).toHaveBeenCalledExactlyOnceWith(-100, 200);
	expect(dragMove.mock.calls).toEqual([
		[-97, 204],
		[-80, 205],
	]);
	expect(dragEnd).toHaveBeenCalledExactlyOnceWith(-80, 206);
	expect(dragCancel).not.toHaveBeenCalled();
	expect(capsule.getAttribute("aria-expanded")).toBe("true");
	await clickToggle();
	expect(capsule.getAttribute("aria-expanded")).toBe("false");
});

it.each(["pointercancel", "lostpointercapture"])(
	"cancels a capsule drag on %s without committing",
	async (type) => {
		await render([item("a")]);
		const capsule = toggle();
		capsule.setPointerCapture = vi.fn();
		await pointer(capsule, "pointerdown");
		await pointer(capsule, "pointermove", { screenX: 140 });
		await pointer(capsule, type);
		await pointer(capsule, "pointermove", { screenX: 150 });
		await pointer(capsule, "pointerup", { screenX: 150 });
		expect(dragStart).toHaveBeenCalledTimes(1);
		expect(dragMove).toHaveBeenCalledExactlyOnceWith(140, 200);
		expect(dragCancel).toHaveBeenCalledTimes(1);
		expect(dragEnd).not.toHaveBeenCalled();
		expect(capsule.getAttribute("aria-expanded")).toBe("false");

		// Cancellation may produce no click; neither keyboard nor the next pointer tap is swallowed.
		await clickToggle();
		expect(capsule.getAttribute("aria-expanded")).toBe("true");
		await pointer(capsule, "pointerdown");
		await pointer(capsule, "pointerup");
		await pointerClick(capsule);
		expect(capsule.getAttribute("aria-expanded")).toBe("false");
	},
);

it("reserves native bounds before the capsule and cards begin opening", async () => {
	const resize = async (width: number, height: number) => {
		Object.defineProperties(popup, {
			innerWidth: { configurable: true, value: width },
			innerHeight: { configurable: true, value: height },
		});
		await act(() => popup.dispatchEvent(new popup.Event("resize")));
	};
	vi.spyOn(desktop.mount, "getBoundingClientRect").mockImplementation(() =>
		cards().length ? new DOMRect(0, 0, 412, 452) : new DOMRect(0, 0, 138, 68),
	);
	await resize(138, 68);
	await render([item("a"), item("b"), item("c")]);
	await clickToggle();
	expect(layout).toHaveBeenLastCalledWith(412, 452);
	expect(disclosure()?.getAttribute("data-open")).toBe("false");
	expect(cards()[0]?.closest("[inert]")).not.toBeNull();

	await resize(412, 68);
	expect(disclosure()?.getAttribute("data-open")).toBe("false");
	await resize(412, 452);
	expect(disclosure()?.getAttribute("data-open")).toBe("true");
	expect(cards()[0]?.closest("[inert]")).toBeNull();
});

it("does not shrink the native window until both capsule and card exits have finished", async () => {
	vi.spyOn(desktop.mount, "getBoundingClientRect").mockImplementation(() =>
		cards().length ? new DOMRect(0, 0, 412, 452) : new DOMRect(0, 0, 138, 68),
	);
	await render([item("a"), item("b"), item("c")]);
	await clickToggle();
	const panel = popupDocument.querySelector<HTMLElement>(".pending-actions-panel");
	const label = popupDocument.querySelector<HTMLElement>(".pending-actions-toggle-label");
	expect(panel && label).toBeTruthy();
	const firstExit = Promise.withResolvers<void>();
	const cardExit = Promise.withResolvers<void>();
	const capsuleExit = Promise.withResolvers<void>();
	Object.defineProperty(panel, "getAnimations", {
		value: vi
			.fn()
			.mockReturnValueOnce([{ finished: firstExit.promise }])
			.mockReturnValue([{ finished: cardExit.promise }]),
	});
	Object.defineProperty(label, "getAnimations", { value: () => [{ finished: capsuleExit.promise }] });
	const frames: FrameRequestCallback[] = [];
	Object.defineProperty(popup, "requestAnimationFrame", {
		value: (fn: FrameRequestCallback) => frames.push(fn),
	});
	await clickToggle();
	expect(cards()[0]?.closest("[inert]")).not.toBeNull();
	expect(layout).toHaveBeenLastCalledWith(412, 452);

	await clickToggle();
	await act(() => firstExit.resolve());
	expect(cards()).toHaveLength(3);
	expect(cards()[0]?.closest("[inert]")).toBeNull();

	await clickToggle();
	await act(() => cardExit.resolve());
	expect(frames).toHaveLength(0);
	await act(() => capsuleExit.resolve());
	expect(frames).toHaveLength(1);
	expect(layout).toHaveBeenLastCalledWith(412, 452);
	await act(() => frames[0]?.(0));
	expect(cards()).toHaveLength(0);
	expect(layout).toHaveBeenLastCalledWith(138, 68);
});

it("renders no popup or workbench content without pending items", async () => {
	await render([]);
	expect(disclosure()).toBeNull();
	expect(host.innerHTML).toBe("");
	expect(layout).not.toHaveBeenCalled();
});

it("immediately lays out collapsed → expanded → collapsed without motion or ResizeObserver callbacks", async () => {
	// A popup can commit its expanded DOM before an observer delivers another notification.
	// Neither realm delivers one here, so the first click must measure the committed DOM itself.
	class SilentResizeObserver {
		observe() {}
		unobserve() {}
		disconnect() {}
	}
	vi.stubGlobal("ResizeObserver", SilentResizeObserver);
	Object.defineProperty(popup, "ResizeObserver", { value: SilentResizeObserver });
	vi.spyOn(desktop.mount, "getBoundingClientRect").mockImplementation(() =>
		cards().length ? new DOMRect(0, 0, 396, 440) : new DOMRect(0, 0, 122, 56),
	);

	await render([item("a"), item("b"), item("c"), item("d")]);
	expect(layout.mock.calls).toEqual([[122, 56]]);
	expect(toggle().getAttribute("aria-label")).toBe("待处理 · 4");
	expect(toggle().getAttribute("aria-expanded")).toBe("false");
	expect(cards()).toHaveLength(0);
	expect(host.innerHTML).toBe("");
	await clickToggle();
	expect(layout.mock.calls).toEqual([
		[122, 56],
		[396, 440],
	]);
	expect(toggle().getAttribute("aria-expanded")).toBe("true");
	expect(cards().map((card) => card.getAttribute("data-pending-item"))).toEqual(["a", "b", "c", "d"]);
	await clickToggle();
	expect(layout.mock.calls).toEqual([
		[122, 56],
		[396, 440],
		[122, 56],
	]);
	expect(toggle().getAttribute("aria-expanded")).toBe("false");
	expect(cards()).toHaveLength(0);
});

it("makes the card itself the session target without a visible open button", async () => {
	const run = vi.fn(async () => {});
	const only = item("a", { actions: [action("allow", "允许一次", "primary", run)] });
	await render([only]);
	expect(toggle().getAttribute("aria-label")).toBe("待处理 · 1");
	expect(cards()).toHaveLength(0);
	await clickToggle();
	expect(openButton("a").textContent).toBe("");
	expect(openButton("a").getAttribute("aria-label")).toContain("去会话");
	expect(cards()[0]?.textContent).not.toContain("去会话");
	for (const control of [openButton("a"), button("允许一次")]) {
		await pointer(control, "pointerdown");
		await pointer(control, "pointermove", { screenX: 140 });
		await pointer(control, "pointerup", { screenX: 140 });
		await pointerClick(control);
	}
	expect(dragStart).not.toHaveBeenCalled();
	expect(dragMove).not.toHaveBeenCalled();
	expect(dragEnd).not.toHaveBeenCalled();
	expect(restore).toHaveBeenCalledTimes(1);
	expect(onOpen).toHaveBeenCalledExactlyOnceWith(only);
	expect(run).toHaveBeenCalledTimes(1);
	expect(restore).toHaveBeenCalledTimes(1);
	expect(onOpen).toHaveBeenCalledTimes(1);
});

it("does not navigate when the workbench cannot be restored", async () => {
	restore.mockResolvedValueOnce(false);
	await render([item("a")]);
	await clickToggle();
	await act(async () => openButton("a").click());
	expect(restore).toHaveBeenCalledTimes(1);
	expect(onOpen).not.toHaveBeenCalled();
	expect(popup.document.querySelector('[role="alert"]')).not.toBeNull();
	expect(cards()).toHaveLength(1);
});

it("shows a busy state, prevents duplicate actions, and reports failure in the popup", async () => {
	let reject!: (error: Error) => void;
	const pending = new Promise<void>((_, fail) => (reject = fail));
	const run = vi.fn(() => pending);
	const only = item("a", {
		actions: [action("allow", "允许一次", "primary", run), action("deny", "拒绝")],
	});
	await render([only]);
	await clickToggle();
	const allow = button("允许一次");
	await act(async () => allow.click());
	expect(allow.textContent).toContain("处理中…");
	expect(allow.disabled).toBe(true);
	expect(button("拒绝").disabled).toBe(true);
	expect(openButton("a").disabled).toBe(false);
	await act(async () => {
		allow.click();
		reject(new Error("backend failure"));
		await pending.catch(() => {});
	});
	expect(run).toHaveBeenCalledTimes(1);
	expect(popup.document.body.textContent).not.toContain("处理中…");
	expect(button("允许一次").disabled).toBe(false);
	expect(popup.document.querySelector('[role="alert"]')?.textContent).toContain("backend failure");
});

it("replaces quick actions with a visible reason when unavailable", async () => {
	const only = item("a", { unavailableReason: "等待远端连接" });
	await render([only]);
	await clickToggle();
	expect(popup.document.body.textContent).toContain("等待远端连接");
	expect(cards()[0]?.querySelectorAll("button:not([data-pending-open])")).toHaveLength(0);
	expect(openButton("a").disabled).toBe(false);
});

it("preserves popup focus on the toggle and returns it there on Escape from a card", async () => {
	await render([item("a"), item("b")]);
	expect(popup.document.activeElement).toBe(popup.document.body);
	await act(() => toggle().focus());
	await clickToggle();
	expect(popup.document.activeElement).toBe(toggle());
	await clickToggle();
	expect(popup.document.activeElement).toBe(toggle());
	await clickToggle();
	const open = openButton("a");
	await act(() => open.focus());
	expect(popup.document.activeElement).toBe(open);
	await act(() => {
		open.dispatchEvent(
			new popup.KeyboardEvent("keydown", {
				key: "Escape",
				bubbles: true,
				cancelable: true,
			}) as unknown as Event,
		);
	});
	expect(toggle().getAttribute("aria-label")).toBe("待处理 · 2");
	expect(popup.document.activeElement).toBe(toggle());
	expect(cards()).toHaveLength(0);
});

it("moves focus to the next card when the focused card resolves and keeps it when a new card arrives", async () => {
	const first = item("a");
	const second = item("b");
	await render([first, second]);
	await clickToggle();
	vi.spyOn(popupDocument, "hasFocus").mockReturnValue(true);
	const secondOpen = openButton("b");
	await act(() => openButton("a").focus());
	await render([second]);
	expect(cards()).toHaveLength(1);
	expect(popup.document.activeElement).toBe(secondOpen);
	await render([item("c"), second]);
	expect(cards()).toHaveLength(2);
	expect(popup.document.activeElement).toBe(secondOpen);
});

it("does not move focus to another card if the popup is in the background", async () => {
	const first = item("a");
	const second = item("b");
	await render([first, second]);
	await clickToggle();
	await act(() => openButton("a").focus());
	const focusNext = vi.spyOn(openButton("b"), "focus");
	vi.spyOn(popupDocument, "hasFocus").mockReturnValue(false);
	await render([second]);
	expect(cards()).toHaveLength(1);
	expect(focusNext).not.toHaveBeenCalled();
});

it("updates the relative waiting time once per minute", async () => {
	const base = 1_000_000;
	vi.useFakeTimers({ now: base });
	await render([item("a", { createdAt: base - 61_000 })]);
	await clickToggle();
	expect(popup.document.body.textContent).toContain("1 分钟前");
	await act(async () => {
		vi.advanceTimersByTime(60_000);
	});
	expect(popup.document.body.textContent).toContain("2 分钟前");
});

// @vitest-environment happy-dom
import { LOCAL_ENVIRONMENT } from "@percho/shared";
import { act, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
	messages: [{ id: "1" }],
	page: {} as object | null,
	loading: false,
	loadOlder: vi.fn(),
}));
vi.mock("./use-channel-history", () => ({
	useChannelHistory: () => ({ ...state, connected: true, enabled: true, hasOlder: true }),
}));
vi.mock("./ChannelMessageList", () => ({
	ChannelMessageList: () => (
		<div>
			{state.messages.map((message) => (
				<div key={message.id} data-channel-message-id={message.id} />
			))}
		</div>
	),
}));
vi.mock("./ChannelComposer", () => ({
	ChannelComposer: () => <textarea aria-label="channel composer" />,
}));
vi.mock("../../i18n", () => ({ useT: () => (key: string) => key }));

import { ChannelView } from "./ChannelView";

it("lets the user queue older history while live updates are loading", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			disconnect() {}
		},
	);
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	state.messages = [{ id: "2" }];
	state.page = {};
	state.loading = true;
	state.loadOlder.mockClear();
	const target = {
		environment: LOCAL_ENVIRONMENT,
		databaseId: "live-older-button",
		projectRoot: "/p",
		topic: "a",
	};
	await act(() => root.render(<ChannelView target={target} />));
	try {
		const button = host.querySelector("button")!;
		expect(button.disabled).toBe(false);
		await act(() => button.click());
		expect(state.loadOlder).toHaveBeenCalledTimes(1);
	} finally {
		await act(() => root.unmount());
		host.remove();
		state.loading = false;
		vi.unstubAllGlobals();
	}
});

it("keeps enough measured clearance when the floating composer changes height", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const callbacks = new Map<Element, ResizeObserverCallback>();
	vi.stubGlobal(
		"ResizeObserver",
		class {
			constructor(private callback: ResizeObserverCallback) {}
			observe(element: Element) {
				callbacks.set(element, this.callback);
			}
			disconnect() {}
		},
	);
	const host = document.createElement("div");
	document.body.append(host);
	let height = 120;
	const rect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
		this: HTMLElement,
	) {
		return this === host.querySelector("textarea")?.parentElement
			? new DOMRect(0, 0, 300, height)
			: new DOMRect();
	});
	const root = createRoot(host);
	state.messages = [{ id: "1" }];
	state.page = {};
	const target = {
		environment: LOCAL_ENVIRONMENT,
		databaseId: "floating-dock",
		projectRoot: "/p",
		topic: "a",
	};
	await act(() => root.render(<ChannelView target={target} />));
	const reserve = () =>
		Number.parseFloat(host.querySelector<HTMLElement>('main [aria-hidden="true"]')!.style.height);
	const initial = reserve();
	expect(initial).toBeGreaterThanOrEqual(height);
	const dock = host.querySelector("textarea")!.parentElement!;
	expect(callbacks.has(dock)).toBe(true);
	height = 220;
	await act(() => callbacks.get(dock)?.([], {} as ResizeObserver));
	expect(reserve()).toBe(initial + 100);
	height = 90;
	await act(() => callbacks.get(dock)?.([], {} as ResizeObserver));
	expect(reserve()).toBe(initial - 30);
	await act(() => root.unmount());
	rect.mockRestore();
	host.remove();
	vi.unstubAllGlobals();
});

it("restores the visible message offset after remount with different measurements", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			disconnect() {}
		},
	);
	const frames = new Map<number, FrameRequestCallback>();
	let frameId = 0;
	vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
		frames.set(++frameId, callback);
		return frameId;
	});
	vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
	let messageTop = 420;
	let unreadable = false;
	const rect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
		this: HTMLElement,
	) {
		if (unreadable) return new DOMRect();
		if (this.tagName === "MAIN") return new DOMRect(0, 0, 0, 200);
		if (this.dataset.channelMessageId) {
			const top = messageTop - (this.closest("main")?.scrollTop ?? 0);
			return new DOMRect(0, top, 0, 100);
		}
		return new DOMRect();
	});
	state.messages = [{ id: "1" }];
	state.page = {};
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const target = {
		environment: LOCAL_ENVIRONMENT,
		databaseId: "remount-anchor",
		projectRoot: "/p",
		topic: "a",
	};
	await act(() => root.render(<ChannelView target={target} />));
	let main = host.querySelector("main") as HTMLElement;
	Object.defineProperty(main, "scrollHeight", { value: 1000 });
	Object.defineProperty(main, "clientHeight", { value: 200 });
	await act(() => {
		main.scrollTop = 800;
		main.dispatchEvent(new Event("scroll"));
		main.scrollTop = 400;
		main.dispatchEvent(new Event("scroll"));
	});
	await act(() => document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })));
	unreadable = true;
	// An unmounted virtual row must not erase the last valid message.
	await act(() => {
		main.scrollTop = 390;
		main.dispatchEvent(new Event("scroll"));
	});
	await act(() => root.render(null));
	unreadable = false;
	messageTop = 670;
	state.page = {};
	state.messages = [];
	await act(() => root.render(<ChannelView target={target} />));
	state.messages = [{ id: "1" }];
	await act(() => root.render(<ChannelView target={target} />));
	// Leave during restoration after a reflow but before its next correction frame.
	messageTop = 710;
	await act(() => document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })));
	unreadable = true;
	await act(() => root.render(null));
	unreadable = false;
	messageTop = 810;
	await act(() => root.render(<ChannelView target={target} />));
	main = host.querySelector("main") as HTMLElement;
	for (let i = 0; i < 4; i++) {
		const callbacks = [...frames.values()];
		frames.clear();
		await act(() =>
			callbacks.forEach((callback) => {
				callback(0);
			}),
		);
	}
	expect(host.querySelector('[data-channel-message-id="1"]')?.getBoundingClientRect().top).toBe(20);
	await act(() => root.unmount());
	rect.mockRestore();
	host.remove();
	vi.unstubAllGlobals();
});

it("preserves the saved message offset through StrictMode remount and later measurements", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	let notify: ResizeObserverCallback | undefined;
	vi.stubGlobal(
		"ResizeObserver",
		class {
			constructor(callback: ResizeObserverCallback) {
				notify = callback;
			}
			observe() {}
			disconnect() {}
		},
	);
	const frames = new Map<number, FrameRequestCallback>();
	let frameId = 0;
	vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
		frames.set(++frameId, callback);
		return frameId;
	});
	vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
	const tick = async () => {
		const callbacks = [...frames.values()];
		frames.clear();
		await act(() =>
			callbacks.forEach((callback) => {
				callback(0);
			}),
		);
	};
	let messageTop = 420;
	const rect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
		this: HTMLElement,
	) {
		if (this.tagName === "MAIN") return { top: 0, bottom: 200 } as DOMRect;
		if (this.dataset.channelMessageId) {
			const top = messageTop - (this.closest("main")?.scrollTop ?? 0);
			return { top, bottom: top + 100 } as DOMRect;
		}
		return new DOMRect();
	});
	state.messages = [{ id: "1" }];
	state.page = {};
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const target = {
		environment: LOCAL_ENVIRONMENT,
		databaseId: "strict-remount-anchor",
		projectRoot: "/p",
		topic: "a",
	};
	const render = () =>
		root.render(
			<StrictMode>
				<ChannelView target={target} />
			</StrictMode>,
		);
	await act(render);
	const main = host.querySelector("main");
	if (!main) throw new Error("missing scroll container");
	Object.defineProperty(main, "scrollHeight", { value: 1000 });
	Object.defineProperty(main, "clientHeight", { value: 200 });
	await act(() => {
		main.scrollTop = 800;
		main.dispatchEvent(new Event("scroll"));
		main.scrollTop = 400;
		main.dispatchEvent(new Event("scroll"));
	});
	const rowTop = () => host.querySelector('[data-channel-message-id="1"]')?.getBoundingClientRect().top;
	expect(rowTop()).toBe(20);
	await act(() => root.render(null));
	messageTop = 670;
	await act(render);
	const remountedMain = host.querySelector("main");
	if (!remountedMain) throw new Error("missing remounted scroll container");
	expect(remountedMain).not.toBe(main);
	expect(rowTop()).toBe(20);
	messageTop = 710;
	await act(() => notify?.([], {} as ResizeObserver));
	expect(rowTop()).toBe(20);
	for (let i = 0; i < 5; i++) await tick();
	expect(frames.size).toBe(0);
	messageTop = 810;
	await act(() => notify?.([], {} as ResizeObserver));
	expect(rowTop()).toBe(20);
	await act(() => root.unmount());
	rect.mockRestore();
	host.remove();
	vi.unstubAllGlobals();
});

it("restores the visible message after variable-height prepend and later measurement", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	let notify: ResizeObserverCallback | undefined;
	vi.stubGlobal(
		"ResizeObserver",
		class {
			constructor(callback: ResizeObserverCallback) {
				notify = callback;
			}
			observe() {}
			disconnect() {}
		},
	);
	const frames = new Map<number, FrameRequestCallback>();
	let frameId = 0;
	vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
		frames.set(++frameId, callback);
		return frameId;
	});
	vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
	const tick = async () => {
		const callbacks = [...frames.values()];
		frames.clear();
		await act(() =>
			callbacks.forEach((callback) => {
				callback(0);
			}),
		);
	};
	state.messages = [{ id: "1" }];
	state.page = {};
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const target = {
		environment: LOCAL_ENVIRONMENT,
		databaseId: "variable-anchor",
		projectRoot: "/p",
		topic: "a",
	};
	const render = () => root.render(<ChannelView target={target} />);
	await act(render);
	const main = host.querySelector("main");
	if (!main) throw new Error("missing scroll container");
	let height = 1000;
	let messageTop = 420;
	Object.defineProperty(main, "scrollHeight", { get: () => height });
	Object.defineProperty(main, "clientHeight", { value: 200 });
	vi.spyOn(main, "getBoundingClientRect").mockReturnValue({ top: 0, bottom: 200 } as DOMRect);
	const rect = () =>
		({ top: messageTop - main.scrollTop, bottom: messageTop - main.scrollTop + 100 }) as DOMRect;
	const row = host.querySelector('[data-channel-message-id="1"]');
	if (!row) throw new Error("missing message");
	vi.spyOn(row, "getBoundingClientRect").mockImplementation(rect);
	await act(() => {
		main.scrollTop = 400;
		main.dispatchEvent(new Event("scroll"));
	});
	await act(() => host.querySelector("button")?.click());
	height = 1400;
	messageTop = 730;
	state.messages = [{ id: "0" }, { id: "1" }];
	await act(render);
	await tick();
	expect(rect().top).toBe(20);
	messageTop = 810;
	height = 1480;
	await act(() => notify?.([], {} as ResizeObserver));
	await tick();
	expect(rect().top).toBe(20);
	const top = main.scrollTop;
	await act(() => main.dispatchEvent(new WheelEvent("wheel", { bubbles: true })));
	messageTop += 100;
	height += 100;
	await act(() => notify?.([], {} as ResizeObserver));
	await tick();
	expect(main.scrollTop).toBe(top);
	expect(state.loadOlder).toHaveBeenCalled();
	await act(() => root.unmount());
	host.remove();
	vi.unstubAllGlobals();
});

it.each([
	["database", { databaseId: "other-db" }],
	["project", { projectRoot: "/other" }],
	["environment", { environment: { kind: "ssh", connectionId: "remote", environmentId: "fixture" } }],
] as const)("restores separate reading positions when only the %s changes", async (dimension, change) => {
	state.messages = [{ id: "1" }];
	state.page = {};
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	let resize: ResizeObserverCallback | undefined;
	vi.stubGlobal(
		"ResizeObserver",
		class {
			constructor(callback: ResizeObserverCallback) {
				resize = callback;
			}
			observe() {}
			disconnect() {}
		},
	);
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const a = {
		environment: LOCAL_ENVIRONMENT,
		databaseId: `position-${dimension}`,
		projectRoot: "/p",
		topic: "news",
	};
	const b = { ...a, ...change };
	const open = (target: typeof a) => act(() => root.render(<ChannelView target={target} />));
	const main = () => {
		const element = host.querySelector("main");
		if (!element) throw new Error("Missing channel history");
		return element;
	};
	const scrollTo = (top: number) =>
		act(() => {
			main().scrollTop = top;
			main().dispatchEvent(new Event("scroll"));
		});
	const measure = () =>
		act(() => {
			Object.defineProperty(main(), "scrollHeight", { configurable: true, value: 1000 });
			Object.defineProperty(main(), "clientHeight", { configurable: true, value: 200 });
			resize?.([], {} as ResizeObserver);
		});
	try {
		await open(a);
		await measure();
		await scrollTo(300);
		await open(b);
		await measure();
		expect(main().scrollTop).toBe(1000);
		await scrollTo(650);
		await open(a);
		expect(main().scrollTop).toBe(300);
		await open(b);
		expect(main().scrollTop).toBe(650);
	} finally {
		await act(() => root.unmount());
		host.remove();
		vi.unstubAllGlobals();
	}
});

it("follows measured content, preserves reading position and anchors older pages across targets", async () => {
	state.messages = [{ id: "1" }];
	state.page = {};
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	let notify: ResizeObserverCallback | undefined;
	vi.stubGlobal(
		"ResizeObserver",
		class {
			constructor(callback: ResizeObserverCallback) {
				notify = callback;
			}
			observe() {}
			disconnect() {}
		},
	);
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const target = { environment: LOCAL_ENVIRONMENT, databaseId: "scroll-test", projectRoot: "/p", topic: "a" };
	let height = 1000;
	const render = (topic: string) => root.render(<ChannelView key={topic} target={{ ...target, topic }} />);
	await act(() => render("a"));
	const main = host.querySelector("main");
	if (!main) throw new Error("missing scroll container");
	Object.defineProperty(main, "scrollHeight", { get: () => height });
	Object.defineProperty(main, "clientHeight", { value: 200 });
	await act(() => notify?.([], {} as ResizeObserver));
	expect(main.scrollTop).toBe(1000);
	height = 1300;
	const selection = vi
		.spyOn(window, "getSelection")
		.mockReturnValue({ toString: () => "selected" } as Selection);
	await act(() => notify?.([], {} as ResizeObserver));
	expect(main.scrollTop).toBe(1000);
	selection.mockRestore();
	await act(() => notify?.([], {} as ResizeObserver));
	expect(main.scrollTop).toBe(1300);
	await act(() => {
		main.scrollTop = 400;
		main.dispatchEvent(new Event("scroll"));
	});
	height = 1500;
	await act(() => notify?.([], {} as ResizeObserver));
	expect(main.scrollTop).toBe(400);
	await act(() => {
		main.scrollTop = 450;
		main.dispatchEvent(new Event("scroll"));
	});
	await act(() => notify?.([], {} as ResizeObserver));
	expect(main.scrollTop).toBe(450);
	await act(() => {
		main.scrollTop = 1300;
		main.dispatchEvent(new Event("scroll"));
	});
	await act(() => host.querySelector("button")?.click());
	height = 1800;
	await act(() => notify?.([], {} as ResizeObserver));
	expect(main.scrollTop).toBe(1300);
	state.messages = [{ id: "0" }, { id: "1" }];
	await act(() => render("a"));
	expect(main.scrollTop).toBe(1600);
	await act(() => main.dispatchEvent(new Event("scroll")));
	height = 2000;
	await act(() => notify?.([], {} as ResizeObserver));
	expect(main.scrollTop).toBe(1600);
	expect(state.loadOlder).toHaveBeenCalled();
	await act(() => render("b"));
	await act(() => render("a"));
	expect(host.querySelector("main")?.scrollTop).toBe(1600);
	await act(() => root.unmount());
	host.remove();
	vi.unstubAllGlobals();
});

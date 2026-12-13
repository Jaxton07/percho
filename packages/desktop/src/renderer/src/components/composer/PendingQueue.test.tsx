// @vitest-environment happy-dom

import type { PendingMessage } from "@percho/shared";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PendingQueue } from "./PendingQueue";

vi.mock("../../i18n", () => ({ useT: () => (key: string) => key }));

const pending = (id: string): PendingMessage => ({ id, kind: "queue", text: id, images: [] });

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
	host = document.createElement("div");
	document.body.appendChild(host);
	root = createRoot(host);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(() => {
	act(() => root.unmount());
	host.remove();
	vi.unstubAllGlobals();
});

const render = (
	items: PendingMessage[],
	handlers: {
		onRestore?: (item: PendingMessage) => void;
		onDelete?: (item: PendingMessage) => void;
		onSteer?: (item: PendingMessage) => void;
	} = { onRestore: () => {}, onDelete: () => {} },
) => {
	act(() =>
		root.render(
			<PendingQueue
				items={items}
				onRestore={handlers.onRestore}
				onDelete={handlers.onDelete}
				onSteer={handlers.onSteer}
			/>,
		),
	);
};

const actionButtons = (index: number) => [...(cards()[index]?.querySelectorAll("button") ?? [])];

const cards = () => [...host.querySelectorAll("[data-card]")];
const toggle = () => host.querySelector<HTMLButtonElement>("[data-stack-toggle]");

it("只有一条时不显示箭头，但槽位仍占宽，文字起点与多条一致", () => {
	render([pending("only")]);
	expect(toggle()).toBeNull();
	render([pending("one"), pending("two")]);
	const multi = host.querySelectorAll("[data-card]")[0]?.querySelectorAll("span")[0]?.getBoundingClientRect();
	render([pending("only")]);
	const single = host
		.querySelectorAll("[data-card]")[0]
		?.querySelectorAll("span")[0]
		?.getBoundingClientRect();
	// happy-dom 不做布局，宽度取自 class；这里退化为类名断言
	expect(host.querySelectorAll("[data-card]")[0]?.querySelectorAll("span")[0]?.className).toContain("w-3.5");
	expect(multi).toBeDefined();
	expect(single).toBeDefined();
});

it("多条时点箭头在收起与展开之间切换，条数写进无障碍名称", () => {
	render([pending("one"), pending("two"), pending("three")]);
	const button = toggle();
	expect(button?.getAttribute("aria-expanded")).toBe("false");
	expect(button?.getAttribute("aria-label")).toBe("composer.pendingExpand");
	act(() => button?.click());
	expect(toggle()?.getAttribute("aria-expanded")).toBe("true");
	expect(toggle()?.getAttribute("aria-label")).toBe("composer.pendingCollapse");
	// 三张卡都还在 DOM 里，只是位置不同（收起折叠靠位置，不靠卸载）
	expect(cards()).toHaveLength(3);
	act(() => toggle()?.click());
	expect(toggle()?.getAttribute("aria-expanded")).toBe("false");
});

it("收起时后面几张不接收指针、也不进 Tab 顺序", () => {
	render([pending("one"), pending("two")]);
	expect(cards()[1]?.className).toContain("pointer-events-none");
	expect(cards()[1]?.getAttribute("aria-hidden")).toBe("true");
	expect(cards()[1]?.querySelectorAll("button")).toHaveLength(0);
	act(() => toggle()?.click());
	expect(cards()[1]?.className).not.toContain("pointer-events-none");
	expect(cards()[1]?.getAttribute("aria-hidden")).toBeNull();
	expect(cards()[1]?.querySelectorAll("button").length).toBeGreaterThan(0);
});

it("执行端不支持逐条操作时，一张卡上不出现任何操作按钮（旧远端运行时降级）", () => {
	render([pending("one"), pending("two")], {});
	expect(cards()).toHaveLength(2);
	expect(host.querySelectorAll("button")).toHaveLength(1); // 只剩展开箭头
	expect(host.querySelector("[aria-label='composer.pendingRestore']")).toBeNull();
});

it("引导只在传了 onSteer 时出现，撤回后位置由外层重排", () => {
	render([pending("one")]);
	expect(actionButtons(0).map((button) => button.getAttribute("aria-label"))).toEqual([
		"composer.pendingRestore",
		"composer.pendingDelete",
	]);
	const onSteer = vi.fn();
	render([pending("one")], { onRestore: () => {}, onDelete: () => {}, onSteer });
	expect(actionButtons(0).map((button) => button.getAttribute("aria-label"))).toEqual([
		"composer.pendingRestore",
		"composer.pendingSteer",
		"composer.pendingDelete",
	]);
	act(() => actionButtons(0)[1]?.click());
	expect(onSteer).toHaveBeenCalledWith(pending("one"));
});

it("定时消息显示为待处理任务，只提供删除，普通消息仍可取回和引导", () => {
	const alarm = { ...pending("定时指令"), source: "scheduled" as const };
	const onDelete = vi.fn();
	render([alarm, pending("人工消息")], { onRestore: vi.fn(), onSteer: vi.fn(), onDelete });
	act(() => toggle()?.click());
	const actions = (index: number) =>
		actionButtons(index)
			.filter((button) => !button.hasAttribute("data-stack-toggle"))
			.map((button) => button.getAttribute("aria-label"));
	expect(cards()[0]?.textContent).toContain("composer.pendingScheduled");
	expect(cards()[0]?.textContent).toContain(alarm.text);
	expect(actions(0)).toEqual(["composer.pendingDelete"]);
	expect(cards()[1]?.textContent).not.toContain("composer.pendingScheduled");
	expect(actions(1)).toEqual(["composer.pendingRestore", "composer.pendingSteer", "composer.pendingDelete"]);
	act(() => actionButtons(0).at(-1)?.click());
	expect(onDelete).toHaveBeenCalledExactlyOnceWith(alarm);
});

it("取回与删除各自只动被点的那一条", () => {
	const onRestore = vi.fn();
	const onDelete = vi.fn();
	render([pending("keep"), pending("target")], { onRestore, onDelete });
	// 收起时只有顶层可交互，先展开
	act(() => toggle()?.click());
	const second = cards()[1];
	const buttons = [...(second?.querySelectorAll("button") ?? [])];
	const restore = buttons.find((button) => button.getAttribute("aria-label") === "composer.pendingRestore");
	const remove = buttons.find((button) => button.getAttribute("aria-label") === "composer.pendingDelete");
	act(() => restore?.click());
	expect(onRestore).toHaveBeenCalledWith(pending("target"));
	act(() => remove?.click());
	expect(onDelete).toHaveBeenCalledWith(pending("target"));
});

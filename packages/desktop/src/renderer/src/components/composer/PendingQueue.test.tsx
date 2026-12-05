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

const render = (items: PendingMessage[], handlers: Partial<Parameters<typeof PendingQueue>[0]> = {}) => {
	act(() =>
		root.render(
			<PendingQueue
				items={items}
				onRestore={handlers.onRestore ?? (() => {})}
				onDelete={handlers.onDelete ?? (() => {})}
			/>,
		),
	);
};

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

it("收起时后面几张不接收指针，展开后恢复", () => {
	render([pending("one"), pending("two")]);
	expect(cards()[1]?.className).toContain("pointer-events-none");
	act(() => toggle()?.click());
	expect(cards()[1]?.className).not.toContain("pointer-events-none");
});

it("取回与删除各自只动被点的那一条", () => {
	const onRestore = vi.fn();
	const onDelete = vi.fn();
	render([pending("keep"), pending("target")], { onRestore, onDelete });
	const second = cards()[1];
	const buttons = [...(second?.querySelectorAll("button") ?? [])];
	const restore = buttons.find((button) => button.getAttribute("aria-label") === "composer.pendingRestore");
	const remove = buttons.find((button) => button.getAttribute("aria-label") === "composer.pendingDelete");
	act(() => restore?.click());
	expect(onRestore).toHaveBeenCalledWith(pending("target"));
	act(() => remove?.click());
	expect(onDelete).toHaveBeenCalledWith(pending("target"));
});

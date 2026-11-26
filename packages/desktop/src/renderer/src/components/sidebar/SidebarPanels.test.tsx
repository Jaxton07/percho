// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { URL as NodeURL } from "node:url";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SidebarPanels } from "./SidebarPanels";

let host: HTMLDivElement;
let root: Root;
function Fixture() {
	const [mode, setMode] = useState<"sessions" | "channels">("sessions");
	const [collapsed, setCollapsed] = useState(false);
	return (
		<>
			<button type="button" onClick={() => setMode("channels")}>
				outside
			</button>
			<button type="button" onClick={() => setCollapsed((value) => !value)}>
				collapse
			</button>
			<SidebarPanels
				mode={mode}
				collapsed={collapsed}
				sessions={
					<>
						<button type="button" onClick={() => setMode("channels")}>
							open
						</button>
						<input aria-label="draft" />
					</>
				}
				channels={
					<>
						<button type="button" onClick={() => setMode("sessions")}>
							back
						</button>
						<input aria-label="filter" />
					</>
				}
			/>
			<main style={{ width: "300px" }}>content</main>
		</>
	);
}
const button = (text: string) =>
	[...host.querySelectorAll("button")].find((item) => item.textContent === text)!;
const pane = (name: string) => host.querySelector<HTMLElement>(`[data-sidebar-panel="${name}"]`)!;
beforeEach(async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(() => root.render(<Fixture />));
});
afterEach(async () => {
	await act(() => root.unmount());
	host.remove();
	vi.unstubAllGlobals();
});
it("立即切换可访问面板并保留两个面板及阅读列宽度", async () => {
	const sessions = pane("sessions");
	const channels = pane("channels");
	expect(channels.hasAttribute("inert")).toBe(true);
	expect(channels.getAttribute("aria-hidden")).toBe("true");
	button("open").focus();
	await act(() => button("open").click());
	expect(pane("sessions")).toBe(sessions);
	expect(pane("channels")).toBe(channels);
	expect(sessions.hasAttribute("inert")).toBe(true);
	expect(sessions.getAttribute("aria-hidden")).toBe("true");
	expect(channels.hasAttribute("inert")).toBe(false);
	expect(document.activeElement).toBe(button("back"));
	expect(host.querySelector("main")?.style.width).toBe("300px");
	expect(channels.className).toContain("motion-reduce:transition-none");
	expect(channels.className).toContain("duration-[var(--session-slide-time)]");
	expect(channels.className).toContain("ease-[var(--session-slide-ease)]");
});
it("转交焦点时不让浏览器把仍在入场的面板滚入视野", async () => {
	const focus = vi.spyOn(button("back"), "focus");
	button("open").focus();
	await act(() => button("open").click());
	expect(document.activeElement).toBe(button("back"));
	expect(focus).toHaveBeenCalledWith({ preventScroll: true });
	focus.mockRestore();
});
it("外部切换不抢焦点，快速反向及收起后不延迟抢焦点", async () => {
	button("outside").focus();
	await act(() => button("outside").click());
	expect(document.activeElement).toBe(button("outside"));
	button("back").focus();
	await act(() => button("back").click());
	expect(document.activeElement).toBe(button("open"));
	await act(() => button("open").click());
	button("collapse").focus();
	await act(() => button("collapse").click());
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 300));
	});
	expect(document.activeElement).toBe(button("collapse"));
	await act(() => button("collapse").click());
	expect(pane("channels").hasAttribute("inert")).toBe(false);
	expect(pane("sessions").hasAttribute("inert")).toBe(true);
	expect(document.activeElement).toBe(button("collapse"));
});

it("侧栏与子代理页面共享时长和缓动，频道入口沿用主要入口字号字重", () => {
	const css = readFileSync(new NodeURL("../../styles/globals.css", import.meta.url), "utf8");
	expect(css).toContain("--session-slide-time: 800ms;");
	expect(css).toContain("--session-slide-ease: cubic-bezier(0.16, 1, 0.3, 1);");
	for (const frame of ["out-left", "in-right", "out-right", "in-left"]) {
		expect(css).toContain(`session-page-${frame} var(--session-slide-time) var(--session-slide-ease) both`);
	}
	const sidebar = readFileSync(new NodeURL("./Sidebar.tsx", import.meta.url), "utf8");
	const header = readFileSync(new NodeURL("./SidebarHeader.tsx", import.meta.url), "utf8");
	expect(sidebar).toMatch(
		/text-ui-14 font-medium text-ink-2 hover:bg-hover"\s+onClick=\{\(\) => setSidebarMode\("channels"\)\}/,
	);
	expect(header).toContain("text-ui-14 font-medium text-ink-2");
});

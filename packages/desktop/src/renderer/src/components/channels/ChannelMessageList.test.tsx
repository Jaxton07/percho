// @vitest-environment happy-dom
import { type ChannelObservedMessage, LOCAL_ENVIRONMENT } from "@percho/shared";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ChannelMessageList } from "./ChannelMessageList";

vi.mock("../../i18n", () => ({
	useT: () => (key: string) => key,
	translate: (_language: string, key: string) => key,
	useI18nStore: { getState: () => ({ language: "en" }), subscribe: () => () => {} },
}));
const openPath = vi.hoisted(() => vi.fn());
const openExternal = vi.hoisted(() => vi.fn());
vi.mock("../../api", () => ({ getPi: () => ({ platform: "darwin", openPath, openExternal }) }));

it("renders agent markdown safely while keeping human text literal", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const target = { environment: LOCAL_ENVIRONMENT, databaseId: "db", projectRoot: "/p", topic: "t" };
	const base = { topic: "t", sender: "s", name: "Alice", handle: null, at: "2026-01-01" };
	const messages: ChannelObservedMessage[] = [
		{
			...base,
			id: "1",
			authorKind: "session",
			body: '**bold** ![remote](https://example.com/a.png) <img src="https://example.com/b.png" onerror="alert(1)"> [file](./secret)',
		},
		{ ...base, id: "2", authorKind: "human", body: "**literal**" },
	];
	await act(() =>
		root.render(<ChannelMessageList target={target} messages={messages} scrollElement={null} />),
	);
	expect(host.querySelector("strong")?.textContent).toBe("bold");
	expect(host.querySelector(".bg-user-bubble")?.textContent).toBe("**literal**");
	expect(host.querySelectorAll('img:not([src^="data:"])')).toHaveLength(0);
	expect(host.querySelector("[onerror]")).toBeNull();
	expect(host.querySelector("img")?.className).toContain("h-6");
	const link = host.querySelector('a[href="./secret"]');
	expect(link).not.toBeNull();
	await act(() => link!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })));
	expect(openPath).not.toHaveBeenCalled();
	expect(openExternal).not.toHaveBeenCalled();
	await act(() => root.unmount());
	host.remove();
	vi.unstubAllGlobals();
});

it("shows saved session titles and a neutral fallback for unnamed sessions", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const target = { environment: LOCAL_ENVIRONMENT, databaseId: "db", projectRoot: "/p", topic: "t" };
	const messages: ChannelObservedMessage[] = [
		{
			id: "1",
			topic: "t",
			sender: "unnamed-id",
			name: "unnamed-id",
			handle: "S01",
			authorKind: "session",
			at: "2026-01-01",
			body: "one",
		},
		{
			id: "2",
			topic: "t",
			sender: "empty-id",
			name: "",
			handle: "S02",
			authorKind: "session",
			at: "2026-01-01",
			body: "two",
		},
		{
			id: "3",
			topic: "t",
			sender: "named-id",
			name: "核对本周的安排",
			handle: "S03",
			authorKind: "session",
			at: "2026-01-01",
			body: "three",
		},
	];
	await act(() =>
		root.render(<ChannelMessageList target={target} messages={messages} scrollElement={null} />),
	);
	expect(host.querySelector('[data-channel-message-id="1"]')?.textContent).toContain("projects.untitled");
	expect(host.querySelector('[data-channel-message-id="2"]')?.textContent).toContain("projects.untitled");
	expect(host.textContent).toContain("核对本周的安排");
	expect(host.textContent).toContain("S01");
	expect(host.textContent).not.toContain("unnamed-id");
	expect(messages[0]!.name).toBe("unnamed-id");
	await act(() => root.unmount());
	host.remove();
	vi.unstubAllGlobals();
});

it("windows a long history in both directions and retains selected text", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const host = document.createElement("main");
	document.body.append(host);
	Object.defineProperty(host, "clientHeight", { value: 500 });
	const rect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
		this: HTMLElement,
	) {
		return {
			top: this === host ? 0 : -host.scrollTop,
			bottom: 0,
			left: 0,
			right: 0,
			width: 0,
			height: 0,
			x: 0,
			y: 0,
			toJSON: () => ({}),
		};
	});
	const root = createRoot(host);
	const target = { environment: LOCAL_ENVIRONMENT, databaseId: "db", projectRoot: "/p", topic: "t" };
	const messages: ChannelObservedMessage[] = Array.from({ length: 1000 }, (_, i) => ({
		id: String(i),
		topic: "t",
		sender: "s",
		authorKind: i === 0 ? "human" : "session",
		name: "Alice",
		handle: "#1",
		at: "2026-01-01",
		body: `message ${i}\nline two`,
	}));
	await act(() =>
		root.render(<ChannelMessageList target={target} messages={messages} scrollElement={host} />),
	);
	await act(() => {
		host.scrollTop = 0;
		host.dispatchEvent(new Event("scroll"));
	});
	expect(host.textContent).toContain("message 0\nline two");
	expect(host.querySelector(".bg-user-bubble")?.textContent).toBe("message 0\nline two");
	expect(host.querySelectorAll("article").length).toBeLessThanOrEqual(160);
	const text = host.querySelector(".bg-user-bubble")?.firstChild;
	if (!text) throw new Error("missing text");
	const selection = window.getSelection();
	const range = document.createRange();
	range.selectNodeContents(text);
	await act(() => {
		selection?.removeAllRanges();
		selection?.addRange(range);
		document.dispatchEvent(new Event("selectionchange"));
	});
	await act(() => {
		host.scrollTop = 50000;
		host.dispatchEvent(new Event("scroll"));
	});
	expect(host.textContent).toContain("message 0\nline two");
	expect(host.textContent).toContain("message 500\nline two");
	await act(() => {
		selection?.removeAllRanges();
		document.dispatchEvent(new Event("selectionchange"));
	});
	expect(host.querySelectorAll("article").length).toBeLessThanOrEqual(160);
	await act(() => {
		host.scrollTop = 99900;
		host.dispatchEvent(new Event("scroll"));
	});
	expect(host.textContent).toContain("message 999\nline two");
	await act(() => root.unmount());
	host.remove();
	rect.mockRestore();
	vi.unstubAllGlobals();
});

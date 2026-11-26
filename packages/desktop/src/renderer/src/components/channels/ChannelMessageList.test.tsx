// @vitest-environment happy-dom
import { type ChannelObservedMessage, LOCAL_ENVIRONMENT } from "@percho/shared";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ChannelMessageList } from "./ChannelMessageList";

vi.mock("../../i18n", () => ({ useT: () => (key: string) => key }));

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

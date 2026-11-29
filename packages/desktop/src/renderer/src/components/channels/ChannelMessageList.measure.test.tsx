// @vitest-environment happy-dom
import { type ChannelObservedMessage, LOCAL_ENVIRONMENT } from "@percho/shared";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ChannelMessageList } from "./ChannelMessageList";

vi.mock("../../i18n", () => ({ useT: () => (key: string) => key }));
vi.mock("../chat/Markdown", () => ({ Markdown: ({ text }: { text: string }) => <div>{text}</div> }));

it("measures variable rows and retains heights when temporarily hidden", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	let hidden = false;
	let notify = () => {};
	vi.stubGlobal(
		"ResizeObserver",
		class {
			constructor(callback: () => void) {
				notify = callback;
			}
			observe() {}
			disconnect() {}
		},
	);
	const host = document.createElement("main");
	document.body.append(host);
	Object.defineProperty(host, "clientHeight", { value: 500 });
	const rect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
		this: HTMLElement,
	) {
		const height = this.dataset.channelRow === undefined ? 0 : Number(this.dataset.channelRow) % 2 ? 200 : 50;
		return {
			top: this === host ? 0 : -host.scrollTop,
			bottom: 0,
			left: 0,
			right: 600,
			width: hidden ? 0 : 600,
			height: hidden ? 0 : height,
			x: 0,
			y: 0,
			toJSON: () => ({}),
		};
	});
	const messages: ChannelObservedMessage[] = Array.from({ length: 300 }, (_, i) => ({
		id: String(i),
		topic: "t",
		sender: "s",
		authorKind: "session",
		name: "Alice",
		handle: null,
		at: "2026-01-01",
		body: `row ${i}`,
	}));
	const target = { environment: LOCAL_ENVIRONMENT, databaseId: "db", projectRoot: "/p", topic: "t" };
	const root = createRoot(host);
	await act(() =>
		root.render(<ChannelMessageList target={target} messages={messages} scrollElement={host} />),
	);
	await act(() => {
		host.scrollTop = 0;
		host.dispatchEvent(new Event("scroll"));
	});
	const spacer = host.firstElementChild?.lastElementChild;
	expect(spacer).toBeInstanceOf(HTMLElement);
	if (!(spacer instanceof HTMLElement)) throw new Error("Missing bottom spacer");
	const before = spacer.style.height;
	hidden = true;
	await act(() => notify());
	const hiddenSpacer = host.firstElementChild?.lastElementChild;
	expect(hiddenSpacer).toBeInstanceOf(HTMLElement);
	if (!(hiddenSpacer instanceof HTMLElement)) throw new Error("Missing bottom spacer while hidden");
	expect(hiddenSpacer.style.height).toBe(before);
	hidden = false;
	await act(() => {
		host.scrollTop = 10000;
		host.dispatchEvent(new Event("scroll"));
	});
	expect(host.textContent).toContain("row 96");
	expect(host.querySelectorAll("article").length).toBeLessThanOrEqual(160);
	await act(() => root.unmount());
	rect.mockRestore();
	host.remove();
	vi.unstubAllGlobals();
});

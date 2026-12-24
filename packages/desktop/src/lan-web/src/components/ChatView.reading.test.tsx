// @vitest-environment happy-dom
import { emptyTranscript, type UIMessage } from "@percho/shared";
import { act, createRef } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useLanStore } from "../store";
import { ChatView, type ChatViewHandle } from "./ChatView";

vi.mock("./Markdown", () => ({ Markdown: () => null }));
vi.mock("./SubagentCard", () => ({ SubagentCard: () => null }));

const row = (timestamp: number, id = `loaded-${timestamp}`): UIMessage => ({
	kind: "user",
	id,
	timestamp,
	text: `Message ${timestamp}`,
	images: [],
});
const rect = (top: number, height: number) => new DOMRect(0, top, 300, height);

it("restores a preferred parent's row after remount and rebase, without restoring a different session", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const parent = "parent";
	const child = "child";
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const ref = createRef<ChatViewHandle>();
	const initial = useLanStore.getState();
	const fixture = (messages: UIMessage[]) => ({ ...emptyTranscript(), messages });
	// Model the viewport in happy-dom (browser geometry and actual scroll input have a separate CDP test).
	const geometry = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
		this: HTMLElement,
	) {
		if (!this.dataset.chatAnchor || !this.parentElement?.classList.contains("chat-content"))
			return rect(0, 200);
		const siblings = Array.from(this.parentElement.children);
		const scroll = this.closest<HTMLElement>(".chat-scroll");
		return rect(siblings.indexOf(this) * 80 - (scroll?.scrollTop ?? 0), 80);
	});
	vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(800);
	vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(200);
	try {
		useLanStore.setState({
			seeded: true,
			transcripts: { parent: fixture([row(1), row(2), row(3)]), child: fixture([row(6)]) },
		});
		await act(() => root.render(<ChatView sessionId={parent} isDark={false} ref={ref} />));
		const scroller = () => host.querySelector<HTMLElement>(".chat-scroll");
		const trigger = host.querySelectorAll<HTMLElement>(".m-user")[1];
		expect(trigger).toBeDefined();
		const scroll = scroller();
		if (!scroll) throw new Error("Missing conversation viewport");
		scroll.scrollTop = 50;
		const saved = ref.current?.captureReadingPosition(trigger);
		expect(saved).toMatchObject({ sessionId: parent, following: false, scrollTop: 50 });
		await act(() =>
			root.render(<ChatView sessionId={child} isDark={false} ref={ref} initialReadingPosition={saved} />),
		);
		expect(scroller()?.scrollTop).toBe(600);
		await act(() => {
			useLanStore.setState({
				transcripts: { parent: fixture([row(0), row(1, "new-1"), row(2, "new-2"), row(3, "new-3")]) },
			});
			root.render(<ChatView sessionId={parent} isDark={false} ref={ref} initialReadingPosition={saved} />);
		});
		expect(scroller()?.scrollTop).toBe(130);
		const savedRow = host.querySelectorAll<HTMLElement>(".m-user")[2]?.closest("[data-chat-anchor]");
		expect(savedRow?.getBoundingClientRect().top).toBe(30);
	} finally {
		await act(() => root.unmount());
		useLanStore.setState(initial);
		geometry.mockRestore();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		host.remove();
	}
});

it("keeps native scrolling ahead of queued stream renders and ignores elastic offsets and layout clamps", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const ref = createRef<ChatViewHandle>();
	const initial = useLanStore.getState();
	const sessionId = "reading";
	let rawTop = 0;
	let viewportHeight = 200;
	let messages = Array.from({ length: 10 }, (_, i) => row(i));
	const max = () => messages.length * 80 - viewportHeight;
	const writeScrollTop = vi.fn((top: number) => {
		rawTop = Math.min(max(), Math.max(0, top));
	});
	vi.spyOn(HTMLElement.prototype, "scrollTop", "get").mockImplementation(() => rawTop);
	vi.spyOn(HTMLElement.prototype, "scrollTop", "set").mockImplementation(writeScrollTop);
	vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(() => messages.length * 80);
	vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(() => viewportHeight);
	vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
		if (!this.dataset.chatAnchor || !this.parentElement) return rect(0, viewportHeight);
		return rect(Array.from(this.parentElement.children).indexOf(this) * 80 - rawTop, 80);
	});
	const publish = () =>
		useLanStore.setState({ transcripts: { [sessionId]: { ...emptyTranscript(), messages } } });
	try {
		await act(() => {
			publish();
			root.render(<ChatView sessionId={sessionId} isDark={false} ref={ref} />);
		});
		const scroll = host.querySelector<HTMLElement>(".chat-scroll");
		if (!scroll) throw new Error("Missing conversation viewport");
		const notifyScroll = () => scroll.dispatchEvent(new Event("scroll"));
		const capture = () => ref.current?.captureReadingPosition();
		const append = async () => {
			messages = [...messages, row(messages.length)];
			await act(publish);
		};
		expect(rawTop).toBe(max());
		writeScrollTop.mockClear();
		rawTop += 25;
		await act(notifyScroll);
		await act(() => root.render(<ChatView sessionId={sessionId} isDark ref={ref} />));
		expect(capture()).toMatchObject({ following: true, scrollTop: max() });
		expect(writeScrollTop).not.toHaveBeenCalled();

		// Compositor position already changed, but React commits the stream update before onScroll.
		rawTop = 155;
		await append();
		await act(notifyScroll);
		expect(capture()).toMatchObject({ following: false, scrollTop: 155 });
		expect(writeScrollTop).not.toHaveBeenCalled();

		viewportHeight = messages.length * 80 - 75;
		rawTop = max();
		await act(notifyScroll);
		await act(publish);
		expect(capture()).toMatchObject({ following: false, scrollTop: 75 });
		viewportHeight = 200;
		await act(publish);
		expect(capture()).toMatchObject({ following: false, scrollTop: 155 });
		writeScrollTop.mockClear();

		rawTop = -35;
		await act(notifyScroll);
		await append();
		expect(capture()).toMatchObject({ following: false, scrollTop: 0 });
		expect(capture()?.anchors[0]?.offset).toBe(0);
		expect(writeScrollTop).not.toHaveBeenCalled();
		rawTop = 0;
		await act(notifyScroll);
		rawTop = max(); // The reader reached the previous end before another streamed row grew it.
		await append();
		expect(capture()).toMatchObject({ following: true, scrollTop: max() });
	} finally {
		await act(() => root.unmount());
		useLanStore.setState(initial);
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		host.remove();
	}
});

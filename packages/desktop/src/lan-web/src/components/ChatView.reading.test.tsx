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
		expect(scroller()?.scrollTop).toBe(800);
		await act(() => {
			useLanStore.setState({
				transcripts: { parent: fixture([row(0), row(1, "new-1"), row(2, "new-2"), row(3, "new-3")]) },
			});
			root.render(<ChatView sessionId={parent} isDark={false} ref={ref} initialReadingPosition={saved} />);
		});
		expect(scroller()?.scrollTop).toBe(130);
		expect(host.querySelectorAll<HTMLElement>(".m-user")[2]?.parentElement?.getBoundingClientRect().top).toBe(
			30,
		);
	} finally {
		await act(() => root.unmount());
		useLanStore.setState(initial);
		geometry.mockRestore();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		host.remove();
	}
});

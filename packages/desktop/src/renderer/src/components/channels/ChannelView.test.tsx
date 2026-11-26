// @vitest-environment happy-dom
import { LOCAL_ENVIRONMENT } from "@percho/shared";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
	getChannelHistory: vi.fn(),
	getChannelWatchConfig: vi.fn(),
	onChannelDataChanged: vi.fn(),
}));
vi.mock("./channel-api", () => ({ channelApi: () => api }));
vi.mock("../../api", () => ({
	getPi: () => ({ cancelComposerEditMenu: async () => {}, showComposerEditMenu: async () => {} }),
}));
vi.mock("../../i18n", () => ({ useT: () => (key: string) => key }));
vi.mock("../chat/Markdown", () => ({ Markdown: ({ text }: { text: string }) => <div>{text}</div> }));
vi.mock("../../stores/remote-connection", () => {
	const state = { status: { state: "disconnected" } };
	return { useRemoteConnectionStore: (select: (s: typeof state) => unknown) => select(state) };
});

import { ChannelAvatar } from "./ChannelAvatar";
import { ChannelView } from "./ChannelView";
import { AVATAR_PRESETS } from "./channel-avatars";

it("loads the bound channel and displays literal full text", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	api.getChannelWatchConfig.mockResolvedValue({ enabled: true });
	api.onChannelDataChanged.mockReturnValue(() => {});
	api.getChannelHistory.mockResolvedValue({
		databaseId: "db",
		projectRoot: "/project",
		topic: "news",
		coveredThrough: "9007199254740993",
		upper: "9007199254740993",
		direction: "older",
		hasMore: false,
		messages: [
			{
				id: "9007199254740993",
				sender: "session-123",
				authorKind: "session",
				name: "Alice",
				handle: "#12",
				at: "2026-01-01T00:00:00Z",
				body: "<img src=x>\nhello",
			},
			{
				id: "2",
				sender: "human",
				authorKind: "human",
				name: "Human",
				at: "2026-01-01T00:00:00Z",
				body: "Hi",
			},
		],
	});
	const target = { environment: LOCAL_ENVIRONMENT, databaseId: "db", projectRoot: "/project", topic: "news" };
	await act(async () => root.render(<ChannelView target={target} />));
	expect(api.getChannelHistory).toHaveBeenCalledWith({
		databaseId: "db",
		projectRoot: "/project",
		topic: "news",
	});
	expect(host.textContent).toContain("<img src=x>\nhello");
	expect(host.querySelectorAll("img")).toHaveLength(1);
	expect(host.querySelector("img")?.getAttribute("src")).toMatch(/^data:image\/svg\+xml/);
	expect(host.textContent).toContain("channels.you");
	expect(host.textContent).toContain("#12");
	expect(host.querySelector(".bg-user-bubble")?.textContent).toBe("Hi");
	expect(
		[...host.querySelectorAll("[data-channel-message-id] p")].every((p) =>
			p.classList.contains("select-text"),
		),
	).toBe(true);
	expect(host.querySelector("[contenteditable]")).not.toBeNull();
	await act(() => root.unmount());
	host.remove();
	vi.unstubAllGlobals();
});

it("subscribes before querying and catches changes while a history query is in flight", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const host = document.createElement("div");
	const root = createRoot(host);
	let notify: ((change: { databaseId: string; kind: "messages" }) => void) | undefined;
	let resolveFirst: ((page: unknown) => void) | undefined;
	const target = {
		environment: LOCAL_ENVIRONMENT,
		databaseId: "dirty-db",
		projectRoot: "/project",
		topic: "news",
	};
	const page = {
		...target,
		subscriberCount: 0,
		archived: false,
		messages: [],
		upper: "1",
		coveredThrough: "1",
		direction: "older",
		hasMore: false,
	};
	api.getChannelHistory
		.mockReset()
		.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					resolveFirst = resolve;
				}),
		)
		.mockResolvedValue({ ...page, direction: "newer", upper: "2", coveredThrough: "2" });
	api.getChannelWatchConfig.mockResolvedValue({ enabled: true });
	api.onChannelDataChanged.mockImplementation((listener) => {
		notify = listener;
		return () => {};
	});
	await act(async () => root.render(<ChannelView target={target} />));
	expect(api.onChannelDataChanged.mock.invocationCallOrder.at(-1)).toBeLessThan(
		api.getChannelHistory.mock.invocationCallOrder[0] ?? 0,
	);
	await act(async () => {
		notify?.({ databaseId: "dirty-db", kind: "messages" });
		resolveFirst?.(page);
	});
	expect(api.getChannelHistory).toHaveBeenCalledTimes(2);
	expect(api.getChannelHistory).toHaveBeenLastCalledWith({
		databaseId: "dirty-db",
		projectRoot: "/project",
		topic: "news",
		after: "1",
	});
	await act(() => root.unmount());
	vi.unstubAllGlobals();
});

it("uses twelve fixed local sprites with stable environment and sender identities", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const host = document.createElement("div");
	const root = createRoot(host);
	expect(AVATAR_PRESETS).toHaveLength(12);
	expect(new Set(AVATAR_PRESETS.map((preset) => preset.id)).size).toBe(12);
	await act(() =>
		root.render(
			<>
				<ChannelAvatar environment="local" sender="one" />
				<ChannelAvatar environment="local" sender="one" />
				<ChannelAvatar environment="remote" sender="one" />
			</>,
		),
	);
	const images = [...host.querySelectorAll("img")].map((img) => img.src);
	expect(images[0]).toBe(images[1]);
	expect(images[0]).not.toBe(images[2]);
	await act(() => root.unmount());
	vi.unstubAllGlobals();
});

// @vitest-environment happy-dom
import { LOCAL_ENVIRONMENT } from "@percho/shared";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
	getChannelHistory: vi.fn(),
	getChannelWatchConfig: vi.fn(),
	onChannelDataChanged: vi.fn(),
	postChannelMessage: vi.fn(),
}));
vi.mock("../../environment-api", () => ({ getExecutionApi: () => api }));
vi.mock("../../api", () => ({
	getPi: () => ({ cancelComposerEditMenu: async () => {}, showComposerEditMenu: async () => {} }),
}));
vi.mock("../../i18n", () => ({ useT: () => (key: string) => key }));
vi.mock("../chat/Markdown", () => ({ Markdown: ({ text }: { text: string }) => <div>{text}</div> }));

import { channelDraftKey, useChannelDrafts } from "../../stores/channel-drafts";
import { useRemoteConnectionStore } from "../../stores/remote-connection";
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

it.each([
	["database", { databaseId: "other-db" }],
	["project", { projectRoot: "/other" }],
	["environment", { environment: { kind: "ssh", connectionId: "remote", environmentId: "fixture" } }],
] as const)(
	"fills the gap after a receipt, isolating same-name channels in another %s",
	async (dimension, change) => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		const host = document.createElement("div");
		document.body.append(host);
		const root = createRoot(host);
		const a = {
			environment: LOCAL_ENVIRONMENT,
			databaseId: `receipt-${dimension}`,
			projectRoot: "/project",
			topic: "news",
		};
		const b = { ...a, ...change };
		const previousStatus = useRemoteConnectionStore.getState().status;
		if (b.environment.kind === "ssh") {
			useRemoteConnectionStore.setState({
				status: {
					revision: 1,
					state: "connected",
					environment: b.environment,
					generation: 1,
					epoch: "fixture",
					instanceId: "fixture",
				},
			});
		}
		const message = (id: string, body: string) => ({
			id,
			topic: "news",
			sender: "human",
			authorKind: "human",
			name: "Human",
			handle: null,
			at: "2026-01-01T00:00:00Z",
			body,
		});
		const page = (
			{ databaseId, projectRoot, topic }: typeof a,
			coveredThrough: string,
			direction: "older" | "newer",
			messages = [message("10", "Already read")],
		) => ({
			databaseId,
			projectRoot,
			topic,
			subscriberCount: 1,
			archived: false,
			upper: coveredThrough,
			coveredThrough,
			direction,
			hasMore: false,
			messages,
		});
		let resolveReceipt!: (value: unknown) => void;
		let resolveHistory!: (value: unknown) => void;
		api.postChannelMessage.mockReset().mockReturnValue(
			new Promise((resolve) => {
				resolveReceipt = resolve;
			}),
		);
		api.getChannelWatchConfig.mockResolvedValue({ enabled: true });
		api.onChannelDataChanged.mockReturnValue(() => {});
		api.getChannelHistory
			.mockReset()
			.mockResolvedValueOnce(page(a, "10", "older"))
			.mockResolvedValueOnce(page(b, "10", "older", [message("10", "Other channel")]))
			.mockReturnValueOnce(
				new Promise((resolve) => {
					resolveHistory = resolve;
				}),
			)
			.mockImplementation(async (request) =>
				request.after === "11"
					? page(a, "13", "newer", [message("12", "In the gap"), message("13", "Submitted")])
					: page(b, "10", "newer", []),
			);
		const open = (target: typeof a) => act(async () => root.render(<ChannelView target={target} />));
		const editorText = () => host.querySelector("[contenteditable]")?.textContent;
		try {
			useChannelDrafts.getState().setText(channelDraftKey(a), "Submitted");
			await open(a);
			await act(async () =>
				host.querySelector<HTMLButtonElement>('button[aria-label^="channels.postSend"]')?.click(),
			);
			const request = api.postChannelMessage.mock.calls[0]?.[0];
			await open(b);
			await act(async () => useChannelDrafts.getState().setText(channelDraftKey(b), "B draft"));
			expect(editorText()).toBe("B draft");
			expect(host.textContent).toContain("Other channel");
			await open(a);
			expect(editorText()).toBe("Submitted");
			expect(host.textContent).not.toContain("Other channel");
			await act(async () => useChannelDrafts.getState().setText(channelDraftKey(a), "A revised draft"));
			await act(async () => resolveReceipt({ ...request, message: message("13", "Submitted") }));
			expect(editorText()).toBe("A revised draft");
			await act(async () => resolveHistory(page(a, "11", "newer", [message("11", "Earlier page")])));
			expect(host.textContent).toContain("In the gap");
			expect(host.querySelectorAll('[data-channel-message-id="13"]')).toHaveLength(1);
			expect(api.postChannelMessage).toHaveBeenCalledOnce();
			await open(b);
			expect(editorText()).toBe("B draft");
			expect(host.querySelector('[data-channel-message-id="13"]')).toBeNull();
			expect(host.textContent).toContain("Other channel");
		} finally {
			await act(async () => root.unmount());
			useRemoteConnectionStore.setState({ status: previousStatus });
			host.remove();
			vi.unstubAllGlobals();
		}
	},
);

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

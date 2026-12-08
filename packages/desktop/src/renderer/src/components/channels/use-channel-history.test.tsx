// @vitest-environment happy-dom
import { type ChannelHistoryPage, LOCAL_ENVIRONMENT } from "@percho/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mergeConfirmedChannelMessage } from "../../stores/channel-history-cache";

const mocks = vi.hoisted(() => ({
	api: { getChannelWatchConfig: vi.fn(), getChannelHistory: vi.fn(), onChannelDataChanged: vi.fn() },
	status: { state: "disconnected" } as Record<string, unknown>,
}));
vi.mock("./channel-api", () => ({ channelApi: () => mocks.api }));
vi.mock("../../stores/remote-connection", () => ({
	useRemoteConnectionStore: Object.assign(
		(selector: (s: unknown) => unknown) => selector({ status: mocks.status }),
		{ getState: () => ({ status: mocks.status }) },
	),
}));

import { useChannelHistory } from "./use-channel-history";

const target = { environment: LOCAL_ENVIRONMENT, databaseId: "hook-test", projectRoot: "/p", topic: "t" };
const page = (overrides: Partial<ChannelHistoryPage> = {}): ChannelHistoryPage => ({
	...target,
	messages: [],
	subscriberCount: 1,
	archived: false,
	upper: "100",
	coveredThrough: "100",
	hasMore: false,
	direction: "older",
	...overrides,
});
function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}
let root: Root;
let container: HTMLElement;
let views: ReturnType<typeof useChannelHistory>[];
function View({ index, value = target }: { index: number; value?: typeof target }) {
	views[index] = useChannelHistory(value);
	return null;
}
beforeEach(() => {
	vi.clearAllMocks();
	views = [];
	mocks.api.getChannelWatchConfig.mockResolvedValue({ enabled: true });
	mocks.api.onChannelDataChanged.mockReturnValue(() => {});
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
	// React's act warnings are otherwise emitted by the test environment.
	Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
});
afterEach(async () => {
	await act(async () => root.unmount());
	container.remove();
});

it("shares one query between views and catches up after an acknowledgement during the first page", async () => {
	const pending = deferred<ChannelHistoryPage>();
	mocks.api.getChannelHistory.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(
		page({
			direction: "newer",
			upper: "102",
			coveredThrough: "102",
			messages: [
				{
					id: "101",
					topic: "t",
					sender: "s",
					authorKind: "human",
					handle: null,
					name: "n",
					at: "now",
					body: "101",
				},
			],
		}),
	);
	await act(async () => {
		root.render(
			<>
				<View index={0} />
				<View index={1} />
			</>,
		);
	});
	expect(mocks.api.getChannelHistory).toHaveBeenCalledTimes(1);
	await act(async () => {
		mergeConfirmedChannelMessage(target, {
			id: "102",
			topic: "t",
			sender: "s",
			authorKind: "human",
			handle: null,
			name: "n",
			at: "now",
			body: "102",
		});
		pending.resolve(page());
	});
	expect(mocks.api.getChannelHistory).toHaveBeenCalledTimes(2);
	expect(mocks.api.getChannelHistory.mock.calls[1]?.[0].after).toBe("100");
	expect(views[0]?.messages.map((m) => m.id)).toEqual(["101", "102"]);
});

it("retains a change received during a query and rechecks availability on restore", async () => {
	const t = { ...target, databaseId: "dirty-sequence" };
	const pending = deferred<ChannelHistoryPage>();
	mocks.api.getChannelHistory
		.mockReturnValueOnce(pending.promise)
		.mockResolvedValue(page({ ...t, direction: "newer" }));
	await act(async () => {
		root.render(<View index={0} value={t} />);
	});
	const onChange = mocks.api.onChannelDataChanged.mock.calls[0]?.[0];
	await act(async () => {
		onChange({ databaseId: t.databaseId, kind: "messages" });
		pending.resolve(page({ ...t }));
	});
	expect(mocks.api.getChannelHistory).toHaveBeenCalledTimes(2);
	Object.defineProperty(document, "hidden", { configurable: true, value: true });
	await act(async () => {
		document.dispatchEvent(new Event("visibilitychange"));
		onChange({ databaseId: t.databaseId, kind: "availability" });
	});
	expect(mocks.api.getChannelHistory).toHaveBeenCalledTimes(2);
	Object.defineProperty(document, "hidden", { configurable: true, value: false });
	await act(async () => {
		document.dispatchEvent(new Event("visibilitychange"));
	});
	expect(mocks.api.getChannelWatchConfig).toHaveBeenCalledTimes(2);
	expect(mocks.api.getChannelHistory).toHaveBeenCalledTimes(3);
});

it("retains changes while draining a partial newer range", async () => {
	const t = { ...target, databaseId: "partial-dirty" };
	const pending = deferred<ChannelHistoryPage>();
	mocks.api.getChannelHistory
		.mockResolvedValueOnce(page({ ...t }))
		.mockReturnValueOnce(pending.promise)
		.mockResolvedValueOnce(page({ ...t, direction: "newer", upper: "102", coveredThrough: "102" }))
		.mockResolvedValueOnce(page({ ...t, direction: "newer", upper: "103", coveredThrough: "103" }));
	await act(async () => {
		root.render(<View index={0} value={t} />);
	});
	await act(async () => {
		views[0]?.refresh();
	});
	const onChange = mocks.api.onChannelDataChanged.mock.calls[0]?.[0];
	await act(async () => {
		onChange({ databaseId: t.databaseId, kind: "messages" });
		pending.resolve(
			page({
				...t,
				direction: "newer",
				upper: "102",
				coveredThrough: "101",
				hasMore: true,
				nextCursor: "next",
			}),
		);
	});
	expect(mocks.api.getChannelHistory).toHaveBeenCalledTimes(4);
	expect(mocks.api.getChannelHistory.mock.calls[2]?.[0].cursor).toBe("next");
	expect(mocks.api.getChannelHistory.mock.calls[3]?.[0].after).toBe("102");
});

it("serves an older request amid repeated invalidations without losing the newer chain", async () => {
	const t = { ...target, databaseId: "fair-pages" };
	const pending = deferred<ChannelHistoryPage>();
	mocks.api.getChannelHistory.mockResolvedValueOnce(page({ ...t, nextCursor: "older", hasMore: true }));
	mocks.api.getChannelHistory.mockReturnValueOnce(pending.promise);
	await act(async () => root.render(<View index={0} value={t} />));
	await act(async () => views[0]?.refresh());
	const onChange = mocks.api.onChannelDataChanged.mock.calls[0]?.[0];
	await act(async () => {
		views[0]?.loadOlder();
		onChange({ databaseId: t.databaseId, kind: "messages" });
		// Stop generating invalidations after a finite number of requests.
		let count = 0;
		mocks.api.getChannelHistory.mockImplementation((request: { cursor?: string }) => {
			if (count++ < 3) onChange({ databaseId: t.databaseId, kind: "messages" });
			return Promise.resolve(
				request.cursor === "older"
					? page({ ...t, coveredThrough: "50" })
					: page({ ...t, direction: "newer", coveredThrough: "102" }),
			);
		});
		pending.resolve(
			page({ ...t, direction: "newer", coveredThrough: "101", hasMore: true, nextCursor: "newer" }),
		);
	});
	const requests = mocks.api.getChannelHistory.mock.calls.map(([request]) => request);
	expect(requests[2]?.cursor).toBe("older");
	expect(requests[3]?.cursor).toBe("newer");
	expect(requests.filter((request) => request.cursor === "older")).toHaveLength(1);
	expect(requests.at(-1)?.after).toBe("102");
	expect(views[0]?.loading).toBe(false);
});

it("recovers from config and history errors through public refresh and invalidation", async () => {
	const t = { ...target, databaseId: "recover-errors" };
	mocks.api.getChannelWatchConfig
		.mockRejectedValueOnce(new Error("config failed"))
		.mockResolvedValue({ enabled: true });
	mocks.api.getChannelHistory
		.mockRejectedValueOnce(new Error("history failed"))
		.mockResolvedValue(page({ ...t }));
	await act(async () => root.render(<View index={0} value={t} />));
	expect(views[0]?.error).toContain("config failed");
	await act(async () => views[0]?.refresh());
	expect(views[0]?.enabled).toBe(true);
	expect(views[0]?.error).toContain("history failed");
	await act(async () =>
		mocks.api.onChannelDataChanged.mock.calls[0]?.[0]({ databaseId: t.databaseId, kind: "messages" }),
	);
	expect(views[0]?.error).toBeUndefined();
	expect(mocks.api.getChannelWatchConfig).toHaveBeenCalledTimes(2);
});

it("serializes a quick A to B to A switch and discards the abandoned page", async () => {
	const a = { ...target, databaseId: "switch-a" };
	const b = { ...target, databaseId: "switch-b" };
	const pending = deferred<ChannelHistoryPage>();
	mocks.api.getChannelHistory.mockImplementation((request: { databaseId: string }) =>
		request.databaseId === a.databaseId ? pending.promise : Promise.resolve(page({ ...b })),
	);
	await act(async () => {
		root.render(<View index={0} value={a} />);
	});
	await act(async () => {
		root.render(<View index={0} value={b} />);
	});
	await act(async () => {
		root.render(<View index={0} value={a} />);
	});
	expect(
		mocks.api.getChannelHistory.mock.calls.filter(([request]) => request.databaseId === a.databaseId),
	).toHaveLength(1);
	mocks.api.getChannelHistory.mockImplementation((request: { databaseId: string }) =>
		Promise.resolve(page({ ...a, ...request })),
	);
	await act(async () => {
		pending.resolve(
			page({
				...a,
				messages: [
					{
						id: "1",
						topic: "t",
						sender: "s",
						authorKind: "human",
						handle: null,
						name: "n",
						at: "now",
						body: "abandoned",
					},
				],
			}),
		);
	});
	expect(
		mocks.api.getChannelHistory.mock.calls.filter(([request]) => request.databaseId === a.databaseId),
	).toHaveLength(2);
	expect(views[0]?.messages).toEqual([]);
});

it("discards a response when the remote generation changes before effect cleanup", async () => {
	const remote = {
		...target,
		databaseId: "stale-gen",
		environment: { kind: "ssh", connectionId: "r", environmentId: "env" },
	} as const;
	mocks.status = {
		state: "connected",
		environment: remote.environment,
		generation: 1,
		instanceId: "i",
		epoch: "e",
	};
	const pending = deferred<ChannelHistoryPage>();
	mocks.api.getChannelHistory.mockReturnValue(pending.promise);
	await act(async () => {
		root.render(<View index={0} value={remote} />);
	});
	await act(async () => {
		mocks.status = { ...mocks.status, generation: 2 };
		pending.resolve(
			page({
				...remote,
				messages: [
					{
						id: "1",
						topic: "t",
						sender: "s",
						authorKind: "human",
						handle: null,
						name: "n",
						at: "now",
						body: "stale",
					},
				],
			}),
		);
	});
	expect(views[0]?.messages).toEqual([]);
});

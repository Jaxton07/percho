// @vitest-environment happy-dom
import {
	emptyTranscript,
	type LanSessionView,
	type LanSnapshot,
	type LanTranscriptHistory,
} from "@percho/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

class Stream extends EventTarget {
	static current: Stream;
	onopen?: () => void;
	onerror?: () => void;
	close = vi.fn();
	constructor() {
		super();
		Stream.current = this;
	}
	frame(event: string, data: unknown) {
		this.dispatchEvent(new MessageEvent(event, { data: JSON.stringify(data) }));
	}
}

const view: LanSessionView = {
	sessionId: "s1",
	name: "Live",
	cwd: "/work",
	agentActive: false,
	compacting: false,
	queued: false,
	currentTool: null,
	assistantTail: null,
	todos: [],
	pendingPermission: null,
	lastError: null,
	stats: null,
	lastActivity: 0,
	goal: { id: "g1", status: "active", elapsedMs: 0, canControl: true },
};

function snapshot(snapshotSeq: number, live?: LanSessionView): LanSnapshot {
	return {
		serverTime: Date.now(),
		list: [],
		views: live ? [live] : [],
		transcripts: live
			? [
					{
						sessionId: live.sessionId,
						state: {
							...emptyTranscript(),
							messages: [{ id: live.sessionId, kind: "user", images: [], text: live.name, timestamp: 1 }],
						},
						truncated: false,
					},
				]
			: [],
		remoteControl: true,
		snapshotSeq,
	};
}

const history: LanTranscriptHistory = {
	sessionId: "s1",
	canContinue: true,
	truncated: true,
	messages: [{ role: "user", text: "Cached history", timestamp: 1, thinking: "", tools: [], images: [] }],
};

let lan: typeof import("./store");
let snapshots: { result: PromiseWithResolvers<Response>; signal: AbortSignal }[];
let histories: PromiseWithResolvers<Response>[];
let writes: PromiseWithResolvers<Response>[];

beforeEach(async () => {
	vi.resetModules();
	vi.useFakeTimers();
	vi.stubGlobal("EventSource", Stream);
	snapshots = [];
	histories = [];
	writes = [];
	vi.stubGlobal("fetch", (path: string, init: RequestInit) => {
		const result = Promise.withResolvers<Response>();
		if (path.startsWith("/api/snapshot")) {
			if (!init.signal) throw new Error("Snapshot must be cancellable");
			snapshots.push({ result, signal: init.signal });
		} else if (path.includes("/transcript?")) histories.push(result);
		else if (path.endsWith("/goal")) writes.push(result);
		else throw new Error(`unexpected request: ${path}`);
		// Intentionally ignores abort: completing obsolete replies must also be harmless.
		return result.promise;
	});
	window.history.replaceState(null, "", "/?t=fixture");
	sessionStorage.clear();
	localStorage.clear();
	lan = await import("./store");
});

afterEach(() => {
	lan.disconnect();
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

function expectEntry<T>(entries: T[], index: number): T {
	const entry = entries[index];
	if (!entry) throw new Error(`Missing request ${index}; got ${entries.length}`);
	return entry;
}

async function connected(live?: LanSessionView) {
	lan.connect();
	Stream.current.onopen?.();
	expectEntry(snapshots, 0).result.resolve(Response.json(snapshot(1, live)));
	await tick();
	expectEntry(snapshots, 1).result.resolve(Response.json(snapshot(2, live)));
	await tick();
	expect(lan.useLanStore.getState().status).toBe("connected");
}

it("times out a held response body despite heartbeats and replays only frames after the new baseline", async () => {
	lan.connect();
	const stream = Stream.current;
	stream.onopen?.();
	const body = Promise.withResolvers<LanSnapshot>();
	expectEntry(snapshots, 0).result.resolve({ ok: true, json: () => body.promise } as Response);
	await tick(7_000);
	stream.frame("ping", {});
	await tick(3_000);
	expect(expectEntry(snapshots, 0).signal.aborted).toBe(true);
	expect(lan.useLanStore.getState().status).toBe("reconnecting");
	await tick(300);
	stream.frame("control", { seq: 8, remoteControl: false });
	stream.frame("view", { sessionId: "s1", seq: 9, view: { ...view, name: "New frame" } });
	expectEntry(snapshots, 1).result.resolve(Response.json(snapshot(7, view)));
	await tick();
	body.resolve(snapshot(1, { ...view, name: "Expired body" }));
	await tick();
	expect(lan.useLanStore.getState()).toMatchObject({
		status: "connected",
		remoteControl: false,
		views: { s1: { name: "New frame" } },
	});
});

it.each(["count", "bytes"] as const)(
	"discards the entire attempt on %s overflow and limits snapshot retries",
	async (mode) => {
		lan.connect();
		const stream = Stream.current;
		stream.onopen?.();
		if (mode === "count") {
			for (let i = 0; i < 300; i++) stream.frame("control", { remoteControl: false, seq: i + 10 });
		} else {
			// Under the limit in UTF-16 units but over it on the wire.
			stream.frame("view", { sessionId: "s1", seq: 99, view: { ...view, name: "树".repeat(400_000) } });
		}
		expect(expectEntry(snapshots, 0).signal.aborted).toBe(true);
		expectEntry(snapshots, 0).result.resolve(Response.json(snapshot(50, view)));
		await tick(2_499);
		expect(snapshots).toHaveLength(1);
		expect(lan.useLanStore.getState().seeded).toBe(false);
		await tick(1);
		expectEntry(snapshots, 1).result.resolve(Response.json(snapshot(51, view)));
		await tick();
		expect(lan.useLanStore.getState()).toMatchObject({
			status: "connected",
			snapshotSeq: 51,
			remoteControl: true,
		});
	},
);

it("cancels snapshots and retries on connection changes and revocation, ignoring old responses", async () => {
	lan.connect();
	const oldStream = Stream.current;
	lan.connect();
	const stream = Stream.current;
	stream.onopen?.();
	expect(oldStream.close).toHaveBeenCalledOnce();
	expect(expectEntry(snapshots, 0).signal.aborted).toBe(true);
	expectEntry(snapshots, 0).result.resolve(new Response(null, { status: 401 }));
	await tick();
	expect(lan.useLanStore.getState().token).toBe("fixture");
	stream.frame("access_revoked", null);
	expect(expectEntry(snapshots, 1).signal.aborted).toBe(true);
	await tick(60_000);
	expect(snapshots).toHaveLength(2);
	expect(lan.useLanStore.getState()).toMatchObject({ token: "", authFailed: true, seeded: false });
});

it("requires a complete snapshot started after the goal response before settling the write", async () => {
	await connected(view);
	lan.useLanStore.getState().select("s1");
	const result = lan.useLanStore.getState().changeGoal("s1", { goalId: "g1", action: "pause" });
	Stream.current.onopen?.();
	await tick();
	expectEntry(writes, 0).resolve(new Response(null, { status: 204 }));
	await result;
	expectEntry(snapshots, 2).result.resolve(Response.json(snapshot(3, view)));
	await tick();
	expect(lan.useLanStore.getState().goalWrites.s1?.state).toBe("refreshing");
	expectEntry(snapshots, 3).result.resolve(
		Response.json(
			snapshot(4, { ...view, goal: { id: "g1", elapsedMs: 0, canControl: true, status: "paused" } }),
		),
	);
	await tick();
	expect(lan.useLanStore.getState().goalWrites.s1).toBeUndefined();
	expect(lan.useLanStore.getState().views.s1?.goal?.status).toBe("paused");
});

it.each([false, true])(
	"rechecks paginated selected history with goal=%s and clears it only when missing",
	async (hasGoal) => {
		await connected();
		const store = lan.useLanStore;
		store.getState().select("s1");
		const result = store.getState().loadTranscript("s1");
		await tick();
		expectEntry(histories, 0).resolve(Response.json({ ...history, ...(hasGoal ? { goal: view.goal } : {}) }));
		await result;
		Stream.current.frame("list", { seq: 3, list: [] });
		await tick();
		expectEntry(histories, 1).resolve(new Response(null, { status: 503 }));
		await tick();
		expect(store.getState()).toMatchObject({
			historyStatus: { s1: "unavailable" },
			historyAccess: { s1: "continue" },
		});
		expect(store.getState().transcripts.s1?.messages[0]).toMatchObject({ text: "Cached history" });
		Stream.current.frame("list", { seq: 4, list: [] });
		await tick();
		expectEntry(histories, 2).resolve(new Response(null, { status: 404 }));
		await tick();
		expect(store.getState().historyStatus.s1).toBe("missing");
		for (const record of [
			store.getState().transcripts,
			store.getState().historyAccess,
			store.getState().historyGoals,
			store.getState().truncated,
		])
			expect(record.s1).toBeUndefined();
	},
);

it("ignores a held history miss after unloading and obtaining a new live baseline", async () => {
	await connected(view);
	lan.useLanStore.getState().select("s1");
	const stream = Stream.current;
	stream.frame("view", { seq: 3, sessionId: "s1", view, unloaded: true });
	await tick();
	expect(histories).toHaveLength(1);
	stream.frame("view", { seq: 4, sessionId: "s1", view });
	await tick(2_500);
	expectEntry(snapshots, 2).result.resolve(Response.json(snapshot(4, { ...view, name: "Reopened" })));
	await tick();
	expectEntry(histories, 0).resolve(new Response(null, { status: 404 }));
	await tick();
	expect(lan.useLanStore.getState().transcripts.s1?.messages[0]).toMatchObject({ text: "Reopened" });
	expect(lan.useLanStore.getState().historyStatus.s1).toBeUndefined();
});

// @vitest-environment happy-dom
import { emptyTranscript, reduceEvent, type ScheduleRun } from "@percho/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
	active: "A",
	renderRow: vi.fn(),
	transcripts: {} as Record<string, any>,
	load: vi.fn(),
	navigation: vi.fn(),
	older: vi.fn(),
	reload: vi.fn(),
	continueOlder: vi.fn(),
	windowed: false,
	longWindow: false,
	rail: false,
	diagnostic: null as string | null,
}));

vi.mock("@percho/shared", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@percho/shared")>();
	return {
		...actual,
		deriveTurnChanges: () => [],
		deriveTurnTimings: () => [],
		isAgentWorking: () => false,
	};
});
vi.mock("../../stores/sessions", () => ({
	reloadSessionHistory: fixture.reload,
	useSessionsStore: Object.assign(
		(select: any) =>
			select({
				activeSessionId: fixture.active,
				sessions: [{ sessionId: fixture.active, modelDiagnostic: fixture.diagnostic }],
			}),
		{
			getState: () => ({ activeSessionId: fixture.active, sessions: [] }),
		},
	),
}));
vi.mock("../../stores/transcript", () => ({
	selectTranscript: (state: any, id: string) => state.bySession[id],
	useTranscriptStore: Object.assign((select: any) => select({ bySession: fixture.transcripts }), {
		getState: () => ({ bySession: fixture.transcripts }),
		setState: (
			update: (state: { bySession: typeof fixture.transcripts }) => { bySession: typeof fixture.transcripts },
		) => {
			fixture.transcripts = update({ bySession: fixture.transcripts }).bySession;
		},
	}),
}));
vi.mock("../../stores/session-history", () => ({ historyOpenEpoch: () => 1, reloadSessionHistory: vi.fn() }));
vi.mock("../../stores/session-history-paging", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../stores/session-history-paging")>()),
	loadHistoryThrough: fixture.load,
	loadOlderHistory: fixture.older,
	loadSessionNavigation: fixture.navigation,
	continueOlderHistory: fixture.continueOlder,
}));
vi.mock("../../stores/ui-preferences", () => ({
	useUiPreferencesStore: (select: any) =>
		select({ codeFontSize: 14, uiFontSize: 14, sessionRailEnabled: false }),
}));
vi.mock("../../stores/session-workspace", () => ({
	useSessionWorkspaceStore: (select: any) => select({ members: [] }),
}));
vi.mock("../../i18n", () => ({ useT: () => (key: string) => key }));
vi.mock("../../lib/use-edge-fade", () => ({ useEdgeFade: () => {} }));
vi.mock("./use-shown-working", () => ({ useShownWorking: () => false }));
vi.mock("./history-image/history-image-service", () => ({
	thumbnailService: () => ({ cancelView: () => {} }),
}));
vi.mock("./history-image/history-image-root", () => ({
	HistoryImageRootProvider: ({ children }: any) => children,
}));
vi.mock("../ui/DeferredDetails", async () => {
	const React = await import("react");
	return { SessionViewContext: React.createContext(null) };
});
vi.mock("./MessageItem", () => ({
	MessageItem: ({ message }: any) => {
		fixture.renderRow();
		return <div data-target={message.id}>{message.text || message.id}</div>;
	},
}));
vi.mock("./MessageRail", () => ({
	MessageRail: ({ onJump }: any) => (
		<>
			<button type="button" onClick={() => onJump({ index: -1, entryId: "old" })}>
				old
			</button>
			<button type="button" onClick={() => onJump({ index: 0 })}>
				loaded
			</button>
		</>
	),
}));
vi.mock("./message-rail", async (importOriginal) => ({
	...(await importOriginal<typeof import("./message-rail")>()),
	turnsInView: () => (fixture.rail ? { from: 1, to: 1 } : null),
}));
vi.mock("./virtual-window", async (importOriginal) => ({
	...(await importOriginal<typeof import("./virtual-window")>()),
	windowFor: (positions: any, top: number) => ({
		start: fixture.rail ? 2 : fixture.longWindow ? 0 : fixture.windowed && top >= 0 ? 1 : 0,
		end: fixture.longWindow ? Math.min(2, positions.count) : (positions.count ?? 2),
	}),
}));
vi.mock("./SelectionToolbar", () => ({ SelectionToolbar: () => null }));
vi.mock("./RetryNote", () => ({ RetryNote: () => null }));
vi.mock("./MetaGroup", () => ({ MetaGroup: () => null }));
vi.mock("./SubagentRunCard", () => ({ SubagentRunCard: () => null }));
vi.mock("./TurnDiffChip", () => ({ TurnDiffChip: () => null }));
vi.mock("../../plugins/Slot", () => ({ Slot: () => null }));

import { notifyConversationSend, sessionReadingPositions } from "../../stores/session-reading-position";
import { MessageList } from "./MessageList";
import { RowPositions } from "./row-positions";

const message = (id: string, entryId = id) => ({
	id,
	entryId,
	kind: "user" as const,
	text: id,
	images: [],
	timestamp: 1,
});
const transcript = () => ({
	messages: [message("present")],
	history: { generation: 1, hasOlder: true },
	baselineRevision: 1,
	agentActive: false,
});
let host: HTMLDivElement;
let root: Root;
let frames: Map<number, FrameRequestCallback>;
let frameId: number;
let writes: number[];
let scrollTop: number;
let height: number;
let rowShift: number;
let rowPositions: Record<string, number>;
let observers: TestResizeObserver[];

class TestResizeObserver {
	readonly targets = new Set<Element>();
	constructor(private callback: ResizeObserverCallback) {
		observers.push(this);
	}
	observe(target: Element) {
		this.targets.add(target);
	}
	unobserve(target: Element) {
		this.targets.delete(target);
	}
	disconnect() {
		this.targets.clear();
	}
	trigger(entries: ResizeObserverEntry[] = []) {
		this.callback(entries, this as unknown as ResizeObserver);
	}
}

async function render(scheduledRun?: ScheduleRun) {
	await act(async () => root.render(<MessageList scheduledRun={scheduledRun} />));
}

async function flushFrame() {
	const pending = [...frames.values()];
	frames.clear();
	await act(async () => {
		for (const callback of pending) callback(0);
	});
}
async function drainFrames() {
	for (let n = 0; frames.size && n < 20; n++) await flushFrame();
	expect(frames.size).toBe(0);
}
function scroller() {
	const result = host.querySelector(".chat-scrollbar");
	if (!result) throw new Error("Missing scroller");
	return result;
}
function button(text: string) {
	const result = [...host.querySelectorAll("button")].find((element) => element.textContent === text);
	if (!result) throw new Error(`Missing button ${text}`);
	return result;
}
async function click(text: string) {
	await act(async () => button(text).click());
}
function deferred() {
	let resolve!: (value: boolean) => void;
	const promise = new Promise<boolean>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}
async function complete(job: ReturnType<typeof deferred>) {
	await act(async () => {
		job.resolve(true);
		await job.promise;
	});
}
function prepend() {
	fixture.transcripts.A = {
		...fixture.transcripts.A,
		messages: [message("old-row", "old"), ...fixture.transcripts.A.messages],
	};
}

beforeEach(async () => {
	sessionReadingPositions.clear();
	fixture.active = "A";
	fixture.transcripts = { A: transcript(), B: transcript() };
	fixture.load.mockReset();
	fixture.navigation.mockReset().mockResolvedValue(null);
	fixture.older.mockReset();
	fixture.reload.mockReset();
	fixture.continueOlder.mockReset();
	fixture.windowed = false;
	fixture.longWindow = false;
	fixture.rail = false;
	fixture.diagnostic = null;
	observers = [];
	height = 1000;
	rowShift = 0;
	rowPositions = {};
	frames = new Map();
	frameId = 0;
	writes = [];
	scrollTop = 0;
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
		const id = ++frameId;
		frames.set(id, callback);
		return id;
	});
	vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
	vi.stubGlobal("ResizeObserver", TestResizeObserver);
	vi.stubGlobal("CSS", { escape: (value: string) => value });
	vi.stubGlobal("matchMedia", () => ({ matches: true }));
	vi.spyOn(HTMLElement.prototype, "scrollTop", "get").mockImplementation(() => scrollTop);
	vi.spyOn(HTMLElement.prototype, "scrollTop", "set").mockImplementation((value) => {
		scrollTop = value;
		writes.push(value);
	});
	vi.spyOn(HTMLElement.prototype, "scrollTo").mockImplementation(function (this: HTMLElement, options: any) {
		this.scrollTop = options.top;
	});
	vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(200);
	vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(() => height);
	vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
		const key = this.getAttribute("data-target");
		const top = key ? (rowPositions[key] ?? 300) + rowShift - scrollTop : 0;
		return { top, bottom: top + 40, height: 40, left: 0, right: 100, width: 100, x: 0, y: top, toJSON() {} };
	});
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await render();
	(host.querySelector("[data-chat-column]") as HTMLElement).style.paddingTop = "0px";
	await drainFrames();
	writes = [];
});
afterEach(async () => {
	await act(() => root.unmount());
	host.remove();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

it("keeps the streaming row mounted and reuses positions until history or row structure changes", async () => {
	const sync = vi.spyOn(RowPositions.prototype, "sync");
	const measure = vi.spyOn(RowPositions.prototype, "setHeight");
	const history = fixture.transcripts.A.history;
	const messages = [...Array.from({ length: 100 }, (_, i) => message(`previous-${i}`)), message("present")];
	const delta = (text: string) => {
		fixture.transcripts.A = reduceEvent(fixture.transcripts.A, {
			type: "message_update",
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: text },
		} as Parameters<typeof reduceEvent>[1]);
	};
	fixture.transcripts.A = reduceEvent({ ...emptyTranscript(), history, messages }, {
		type: "turn_start",
	} as Parameters<typeof reduceEvent>[1]);
	delta("A first reply");
	await render();
	await drainFrames();
	const key = fixture.transcripts.A.streaming.id;
	const row = () => host.querySelector<HTMLElement>(`[data-target="${key}"]`);
	const first = row();
	if (!first) throw new Error("Missing live row");
	expect(first.textContent).toBe("A first reply");
	const rowObserver = observers.find((observer) => observer.targets.has(first));
	if (!rowObserver) throw new Error("Missing live-row observer");
	sync.mockClear();
	delta(" and more detail");
	await render();
	await drainFrames();
	expect(row()).toBe(first);
	expect(row()?.textContent).toBe("A first reply and more detail");
	expect(sync).not.toHaveBeenCalled();
	expect(rowObserver.targets.has(first)).toBe(true);
	first.style.marginTop = "0px";
	first.style.marginBottom = "0px";
	await act(async () =>
		rowObserver.trigger([
			{
				target: first,
				contentRect: first.getBoundingClientRect(),
				borderBoxSize: [],
				contentBoxSize: [],
				devicePixelContentBoxSize: [],
			},
		]),
	);
	expect(measure).toHaveBeenCalledWith(key, 40);
	prepend();
	await render();
	expect(sync).toHaveBeenCalledTimes(1);
	expect(row()).toBe(first);
});

it("does not display internal channel wake pause notes or clear the underlying pause", async () => {
	const pause = { reason: "stopped", message: "internal pause detail", timestamp: 1 };
	fixture.transcripts.A = { ...fixture.transcripts.A, channelWakePause: pause };
	await render();
	expect(host.textContent).not.toContain("channelWakePause.");
	expect(host.textContent).not.toContain(pause.message);
	expect(fixture.transcripts.A.channelWakePause).toBe(pause);
});

it("does not render an obsolete compaction freeze as a second failure explanation", async () => {
	const pause = { reason: "failed", errorMessage: "legacy compaction freeze detail" };
	fixture.transcripts.A = { ...fixture.transcripts.A, compactionPause: pause };
	await render();
	expect(host.textContent).not.toContain("compaction.paused.");
	expect(host.textContent).not.toContain(pause.errorMessage);
	expect(fixture.transcripts.A.compactionPause).toBe(pause);
});

describe("MessageList scroll regressions", () => {
	it("滚动时渲染窗口和导航高亮不变就不重绘消息", async () => {
		scrollTop = 550;
		await act(async () => scroller().dispatchEvent(new Event("scroll")));
		await drainFrames();
		fixture.renderRow.mockClear();
		scrollTop = 560;
		await act(async () => scroller().dispatchEvent(new Event("scroll")));
		await drainFrames();
		expect(fixture.renderRow).not.toHaveBeenCalled();
	});
	it("模型诊断在消息滚动区域外，展开时不占虚拟行坐标", async () => {
		fixture.diagnostic = "long model warning\n".repeat(100);
		await render();
		const notice = host.querySelector("details[role=status]") as HTMLDetailsElement;
		expect(notice).not.toBeNull();
		expect(scroller().contains(notice)).toBe(false);
		expect(host.querySelector("[data-chat-column]")?.contains(notice)).toBe(false);
		await act(async () => {
			notice.open = true;
		});
		await drainFrames();
		expect(host.querySelector("[data-target=present]")).not.toBeNull();
	});
	it.each([
		{ deltaY: 1, deltaX: 0 },
		{ deltaY: 0, deltaX: 20 },
	])("keeps following at the bottom after wheel $deltaY/$deltaX", async ({ deltaY, deltaX }) => {
		scrollTop = height - 200;
		await act(async () =>
			scroller().dispatchEvent(new WheelEvent("wheel", { deltaY, deltaX, bubbles: true })),
		);
		height = 1400;
		writes = [];
		await act(async () => {
			for (const observer of observers) observer.trigger();
		});
		await drainFrames();
		expect(writes).toContain(1400);
	});

	it("keeps the visible anchor mounted and restores it after a long ordinary prepend", async () => {
		fixture.longWindow = true;
		fixture.transcripts.A = {
			...fixture.transcripts.A,
			messages: [message("temporary"), message("present")],
		};
		scrollTop = 0;
		await render();
		await act(async () => scroller().dispatchEvent(new WheelEvent("wheel", { deltaY: -1, bubbles: true })));
		expect(fixture.older).toHaveBeenCalledWith("A", expect.any(Function), expect.any(Function));
		const beforePrepend = fixture.older.mock.calls[0]?.[1];
		if (!beforePrepend) throw new Error("Missing prepend anchor callback");
		// An intervening update consumes the initial wheel anchor while the page is loading.
		fixture.transcripts.A = { ...fixture.transcripts.A, messages: [message("present")] };
		await render();
		const original = host.querySelector('[data-target="present"]');
		if (!original) throw new Error("Missing original anchor");
		const before = original.getBoundingClientRect().top;
		await act(async () => {
			beforePrepend();
			rowShift = 5000;
			fixture.transcripts.A = {
				...fixture.transcripts.A,
				messages: [...Array.from({ length: 100 }, (_, i) => message(`older-${i}`)), message("present")],
			};
			root.render(<MessageList />);
		});
		const anchor = host.querySelector('[data-target="present"]');
		expect(anchor).not.toBeNull();
		expect(anchor?.getBoundingClientRect().top).toBe(before);
		expect(scrollTop).toBe(5000);
	});

	it("Alt+Up jumps to the current turn when its question is outside the window", async () => {
		fixture.rail = true;
		fixture.transcripts.A = {
			...fixture.transcripts.A,
			messages: [
				message("previous"),
				message("current"),
				{ ...message("reply"), kind: "assistant", thinking: "", tools: [] },
			],
		};
		scrollTop = 1000;
		await render();
		await drainFrames();
		expect(host.querySelector('[data-target="current"]')).toBeNull();
		const positions = new RowPositions(24);
		positions.sync(["previous", "current", "reply"].map((key) => ({ key, kind: "user" })));
		writes = [];
		await act(async () =>
			document.body.dispatchEvent(
				new KeyboardEvent("keydown", { key: "ArrowUp", altKey: true, bubbles: true }),
			),
		);
		await drainFrames();
		expect(writes).toContain(positions.offsetOf(1) - 12);
	});
});

async function readAt(top: number) {
	await act(async () => scroller().dispatchEvent(new WheelEvent("wheel", { deltaY: -500, bubbles: true })));
	scrollTop = top;
	await act(async () => scroller().dispatchEvent(new Event("scroll", { bubbles: true })));
	await drainFrames();
}

function visibleOffset(id: string) {
	const row = host.querySelector(`[data-target="${id}"]`);
	return row ? row.getBoundingClientRect().top - scroller().getBoundingClientRect().top : null;
}

it("restores each conversation's visible message instead of its old scrollTop", async () => {
	fixture.transcripts.A.messages = [message("a-reading")];
	fixture.transcripts.B.messages = [message("b-reading")];
	await render();
	await drainFrames();
	await readAt(310);
	expect(visibleOffset("a-reading")).toBe(-10);
	fixture.active = "B";
	await render();
	await drainFrames();
	expect(writes.at(-1)).toBe(height);
	await readAt(275);
	expect(visibleOffset("b-reading")).toBe(25);
	fixture.active = "A";
	rowShift = 200;
	height += 800;
	await render();
	await drainFrames();
	expect(visibleOffset("a-reading")).toBe(-10);
	fixture.active = "B";
	rowShift = 0;
	await render();
	await drainFrames();
	expect(visibleOffset("b-reading")).toBe(25);
});

it("keeps reading through replacement history and a passive near-bottom resize", async () => {
	await readAt(315);
	fixture.transcripts.A = {
		...fixture.transcripts.A,
		messages: [message("restored-present", "present"), message("newest-user")],
		history: { generation: 2, hasOlder: true },
	};
	await render();
	await drainFrames();
	expect(visibleOffset("restored-present")).toBe(-15);
	height = 540;
	await act(async () => scroller().dispatchEvent(new Event("scroll", { bubbles: true })));
	height = 1500;
	await act(async () => {
		for (const observer of observers) observer.trigger();
	});
	await drainFrames();
	expect(visibleOffset("restored-present")).toBe(-15);
	await click("message.scrollToBottom");
	height = 2000;
	await act(async () => {
		for (const observer of observers) observer.trigger();
	});
	await drainFrames();
	expect(writes.at(-1)).toBe(2000);
});

it("captures and restores the visible message during automatic cursor recovery", async () => {
	await readAt(315);
	sessionReadingPositions.delete("A");
	fixture.older.mockImplementationOnce(async () => {
		fixture.transcripts.A.historyFetch = { error: "HISTORY_CURSOR_INVALID: source or open instance changed" };
	});
	fixture.reload.mockImplementationOnce(async () => {
		fixture.transcripts.A = {
			...fixture.transcripts.A,
			historyFetch: undefined,
			history: { generation: 2, hasOlder: true, cursor: "fresh" },
			messages: [message("restored-present", "present"), message("newest-user")],
		};
		root.render(<MessageList />);
		return { transcript: { history: fixture.transcripts.A.history } };
	});
	await click("message.historyLoadEarlier");
	await drainFrames();
	expect(fixture.reload).toHaveBeenCalledExactlyOnceWith("A", false, expect.any(Function));
	expect(fixture.continueOlder).toHaveBeenCalledExactlyOnceWith(
		"A",
		{ firstEntryId: undefined, pages: 0 },
		expect.objectContaining({ cursor: "fresh" }),
		expect.any(Function),
	);
	expect(visibleOffset("restored-present")).toBe(-15);
});

it("follows an explicit send, not a user row received in the background", async () => {
	await readAt(310);
	fixture.transcripts.A = {
		...fixture.transcripts.A,
		messages: [...fixture.transcripts.A.messages, message("background-user")],
	};
	await render();
	await drainFrames();
	expect(visibleOffset("present")).toBe(-10);
	await act(async () => notifyConversationSend("B"));
	expect(visibleOffset("present")).toBe(-10);
	await act(async () => notifyConversationSend("A"));
	expect(writes.at(-1)).toBe(height);
});

it.each(["restore", "switch", "wheel"])("handles a paged bookmark after unload: %s", async (action) => {
	await readAt(315);
	fixture.active = "B";
	await render();
	fixture.transcripts.A = { messages: [] };
	fixture.active = "A";
	writes = [];
	await render();
	await drainFrames();
	expect(writes).toEqual([]);
	const job = deferred();
	fixture.load.mockReturnValueOnce(job.promise);
	fixture.transcripts.A = {
		...transcript(),
		history: { generation: 2, hasOlder: true },
		messages: [message("new-tail")],
	};
	await render();
	expect(fixture.load).toHaveBeenCalledWith("A", "present", undefined, expect.any(Function));
	expect((host.querySelector("[data-chat-column]") as HTMLElement).style.visibility).toBe("hidden");
	if (action === "switch") {
		fixture.active = "B";
		await render();
	} else if (action === "wheel") await readAt(270);
	await drainFrames();
	writes = [];
	fixture.transcripts.A = {
		...fixture.transcripts.A,
		messages: [message("old-reprojected", "present"), message("new-tail")],
	};
	await complete(job); // Store installation can finish before React has committed its new rows.
	await render();
	await drainFrames();
	if (action === "restore") expect(visibleOffset("old-reprojected")).toBe(-15);
	else expect(writes).toEqual([]);
});

it("uses a nearby row during a paging failure without replacing the original bookmark", async () => {
	rowPositions.nearby = 350;
	fixture.transcripts.A.messages.push(message("nearby"));
	await render();
	await readAt(322);
	fixture.load.mockResolvedValueOnce(false);
	fixture.transcripts.A = {
		...transcript(),
		history: { generation: 2, hasOlder: true },
		messages: [message("nearby")],
		historyFetch: { error: "fixture read failed" },
	};
	writes = [];
	await render();
	await drainFrames();
	expect(visibleOffset("nearby")).toBe(28);
	expect((host.querySelector("[data-chat-column]") as HTMLElement).style.visibility).not.toBe("hidden");
	const job = deferred();
	fixture.load.mockReturnValueOnce(job.promise);
	await click("message.historyLoadEarlier");
	fixture.transcripts.A = { ...fixture.transcripts.A, messages: [message("present")] };
	await render();
	await complete(job);
	await drainFrames();
	expect(visibleOffset("present")).toBe(-22);
});

it("finds and restores a live reply reprojected in an older turn after reconnect", async () => {
	const sent = { ...message("live-user"), entryId: undefined, timestamp: 42 };
	const reply = {
		id: "live-reply",
		kind: "assistant",
		text: "A long in-progress reply.",
		thinking: "",
		tools: [],
	};
	rowPositions["live-user"] = 50;
	fixture.transcripts.A.messages = [sent, reply];
	await render();
	await readAt(320);
	fixture.navigation.mockResolvedValueOnce({
		entries: [{ entryId: "persisted-turn", timestamp: sent.timestamp }],
	});
	const job = deferred();
	fixture.load.mockReturnValueOnce(job.promise);
	fixture.transcripts.A = {
		...transcript(),
		history: { generation: 2, hasOlder: true },
		messages: [message("newer-turn"), { ...reply, id: "unrelated-same-text" }],
	};
	await render();
	expect(fixture.load).toHaveBeenCalledWith("A", "persisted-turn", undefined, expect.any(Function));
	const finishedReply = { ...reply, id: "persisted-reply", text: `${reply.text} More text.` };
	fixture.transcripts.A.messages = [
		{ ...sent, id: "persisted-user", entryId: "persisted-turn" },
		finishedReply,
		...fixture.transcripts.A.messages,
	];
	rowPositions["persisted-user"] = 50;
	rowPositions["persisted-reply"] = 500;
	await complete(job);
	await render();
	await drainFrames();
	expect(visibleOffset("persisted-reply")).toBe(-20);
});

it("keeps the first visible row when an abandoned reading page arrives after Home", async () => {
	await readAt(315);
	const pager = await vi.importActual<typeof import("../../stores/session-history-paging")>(
		"../../stores/session-history-paging",
	);
	const page = { history: { generation: 2, hasOlder: false }, messages: [message("present")] };
	let release!: (value: typeof page) => void;
	const getSessionHistoryPage = vi.fn(
		() =>
			new Promise<typeof page>((done) => {
				release = done;
			}),
	);
	vi.stubGlobal("pi", { forEnvironment: () => ({ getSessionHistoryPage }) });
	fixture.load.mockImplementationOnce(pager.loadHistoryThrough);
	fixture.transcripts.A = {
		...transcript(),
		history: { generation: 2, hasOlder: true, cursor: "previous" },
		messages: [message("first-loaded")],
	};
	rowPositions["first-loaded"] = 10;
	await render();
	expect(getSessionHistoryPage).toHaveBeenCalledOnce();
	await act(async () => {
		document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
		scrollTop = 0;
		scroller().dispatchEvent(new Event("scroll", { bubbles: true }));
	});
	expect(visibleOffset("first-loaded")).toBe(10);
	await act(async () => release(page));
	// Emulate the geometry of a page prepended at scrollTop 0, where native scroll anchoring is inactive.
	if (fixture.transcripts.A.messages[0].id === "present") rowPositions["first-loaded"] += 250;
	await render();
	await drainFrames();
	expect(visibleOffset("first-loaded")).toBe(10);
});

it.each(["pending", "landed", "superseded"])(
	"renews a scheduled target only while pending: %s",
	async (action) => {
		const old = deferred();
		fixture.load.mockReturnValueOnce(old.promise);
		const run = { id: "run", entryId: "old" } as ScheduleRun;
		await render(run);
		if (action === "landed") {
			fixture.transcripts.A = { ...transcript(), messages: [message("present"), message("old-row", "old")] };
			rowPositions["old-row"] = 320;
			await complete(old);
			await render(run);
			await drainFrames();
			expect(visibleOffset("old-row")).toBe(12);
		} else if (action === "superseded") {
			await readAt(315);
		}
		const renewed = deferred();
		fixture.load.mockReturnValueOnce(renewed.promise);
		fixture.transcripts.A = { ...transcript(), history: { generation: 2, hasOlder: true } };
		await render(run);
		expect(fixture.load).toHaveBeenCalledTimes(action === "pending" ? 2 : 1);
		if (action === "landed") return;
		await complete(old);
		if (action === "pending") {
			prepend();
			await complete(renewed);
			await render(run);
			await drainFrames();
			expect(visibleOffset("old-row")).toBe(12);
		} else {
			await drainFrames();
			expect(visibleOffset("present")).toBe(-15);
		}
	},
);

it("does not jump to a scheduled turn whose late index arrives after a user scroll", async () => {
	let release!: (navigation: { entries: { entryId: string; timestamp: number }[] }) => void;
	fixture.navigation.mockReturnValueOnce(
		new Promise((resolve) => {
			release = resolve;
		}),
	);
	fixture.transcripts.A.history = { generation: 2, hasOlder: true };
	await render({ id: "run", messageTimestamp: 413 } as ScheduleRun);
	await readAt(320);
	await act(async () => release({ entries: [{ entryId: "old", timestamp: 413 }] }));
	await drainFrames();
	expect(fixture.load).not.toHaveBeenCalled();
	expect(visibleOffset("present")).toBe(-20);
});

it("End resumes following when a layout clamp is already at the bottom", async () => {
	await readAt(310);
	height = 510;
	await act(async () => scroller().dispatchEvent(new Event("scroll", { bubbles: true })));
	await act(async () =>
		document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true })),
	);
	height = 1200;
	await act(async () => {
		for (const observer of observers) observer.trigger();
	});
	await drainFrames();
	expect(writes.at(-1)).toBe(1200);
});

describe("MessageList jump races", () => {
	it.each([false, true])("ignores a slow A jump after switching %s", async (back) => {
		const job = deferred();
		fixture.load.mockReturnValueOnce(job.promise);
		await click("old");
		expect(fixture.load).toHaveBeenCalledWith("A", "old", undefined, expect.any(Function));
		fixture.active = "B";
		await render();
		if (back) {
			fixture.active = "A";
			await render();
		}
		prepend();
		await render();
		await drainFrames();
		writes = [];
		await complete(job);
		await drainFrames();
		expect(writes).toEqual([]);
	});
	it.each(["bottom", "wheel", "new click"])("cancels a loading jump on %s", async (action) => {
		const job = deferred();
		fixture.load.mockReturnValueOnce(job.promise);
		await click("old");
		if (action === "bottom") await click("message.scrollToBottom");
		if (action === "wheel")
			await act(async () => scroller().dispatchEvent(new WheelEvent("wheel", { deltaY: 1, bubbles: true })));
		if (action === "new click") await click("loaded");
		await drainFrames();
		prepend();
		await render();
		await drainFrames();
		writes = [];
		await complete(job);
		await drainFrames();
		expect(writes).toEqual([]);
	});
	it("cancels the next alignment frame after switching sessions mid-alignment", async () => {
		await click("loaded");
		await flushFrame();
		expect(writes).toContain(288);
		expect(frames.size).toBeGreaterThan(0);
		fixture.active = "B";
		await render();
		writes = [];
		await drainFrames();
		expect(writes).toEqual([]);
	});
	it("keeps the jump through same-generation prepend and programmatic scroll", async () => {
		const job = deferred();
		fixture.load.mockReturnValueOnce(job.promise);
		await click("old");
		await act(async () => scroller().dispatchEvent(new Event("scroll", { bubbles: true })));
		prepend();
		await render();
		await complete(job);
		writes = [];
		await drainFrames();
		expect(writes).toContain(288);
	});
	it("coarsely positions and then precisely aligns an already loaded target outside the window", async () => {
		fixture.windowed = true;
		await render();
		(host.querySelector("[data-chat-column]") as HTMLElement).style.paddingTop = "0px";
		expect(host.querySelector('[data-target="present"]')).toBeNull();
		await click("loaded");
		writes = [];
		await drainFrames();
		expect(writes).toContain(-12);
		expect(writes).toContain(288);
	});
});

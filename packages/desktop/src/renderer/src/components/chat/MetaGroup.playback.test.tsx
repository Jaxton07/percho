// @vitest-environment happy-dom

import {
	type ActivityEntry,
	type AgentSessionEvent,
	buildChatRows,
	emptyTranscript,
	type MetaItem,
	reduceEvent,
	type UIToolCall,
} from "@percho/shared";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, assert, expect, it, vi } from "vitest";
import { createEventBoundary } from "../../stores/session-event-boundary";
import * as animation from "./activity-status-animation";
import { MetaGroup } from "./MetaGroup";

vi.mock("thinking-orbs", () => ({ ThinkingOrb: () => <span /> }));
const locale = vi.hoisted(() => ({ language: "en" }));
vi.mock("../../i18n", async () => {
	const { en } = await import("../../i18n/en");
	const { zh } = await import("../../i18n/zh");
	return {
		useI18nStore: (select: (s: typeof locale) => unknown) => select(locale),
		useT: () => (key: string) =>
			key
				.split(".")
				.reduce<unknown>(
					(value, part) => (value as Record<string, unknown>)?.[part],
					locale.language === "en" ? en : zh,
				) ?? key,
	};
});

let root: ReturnType<typeof createRoot> | undefined;
let host: HTMLDivElement | undefined;
const animations: Array<
	Animation & { finish: () => void; node: Element; frames: Keyframe[]; timing: KeyframeAnimationOptions }
> = [];
function mount() {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.spyOn(document, "hasFocus").mockReturnValue(true);
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			disconnect() {}
		},
	);
	vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
		return {
			x: 0,
			y: 0,
			width: this.tagName === "svg" ? 500 : 180,
			height: 24,
			top: 0,
			bottom: 24,
			left: this.tagName === "svg" ? 188 : 0,
			right: this.tagName === "svg" ? 688 : 180,
			toJSON() {},
		} as DOMRect;
	});
	vi.spyOn(Element.prototype, "animate").mockImplementation(function (this: Element, frames, timing) {
		let resolve!: (value: Animation) => void;
		const animation = {
			node: this,
			frames,
			timing,
			currentTime: 0,
			startTime: 0,
			playState: "running",
			finished: new Promise<Animation>((done) => {
				resolve = done;
			}),
			play() {
				this.playState = "running";
			},
			pause() {
				this.playState = "paused";
			},
			cancel: vi.fn(),
			finish() {
				this.playState = "finished";
				resolve(this as unknown as Animation);
			},
		};
		animations.push(animation as unknown as (typeof animations)[number]);
		return animation as unknown as Animation;
	});
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
}
function mockFieldWidth(width: number) {
	const original = vi.mocked(Element.prototype.getBoundingClientRect).getMockImplementation();
	assert(original, "Missing rectangle mock");
	vi.mocked(Element.prototype.getBoundingClientRect).mockImplementation(function (this: Element) {
		const rect = original.call(this);
		return this.tagName === "svg" ? { ...rect, width, right: rect.left + width } : rect;
	});
}

function item(name: string, extras: Partial<UIToolCall> = {}, thinking = false): MetaItem {
	const tool: UIToolCall = {
		key: "call",
		id: "call",
		name,
		args: "{}",
		output: "",
		state: "running",
		blockIndex: 0,
		...extras,
	};
	const activity: ActivityEntry[] = [{ id: "c0", kind: "tool", name, args: tool.args }];
	if (thinking) activity.push({ id: "t1", kind: "thinking", text: "private reasoning" });
	return { sourceId: "message", thinking: thinking ? "private reasoning" : "", tools: [tool], activity };
}
async function render(
	value: MetaItem,
	props: { working?: boolean; endImmediately?: boolean; viewKey?: string } = {},
) {
	await act(() => root?.render(<MetaGroup items={[value]} working {...props} />));
}
function text() {
	return host?.querySelector("summary")?.textContent;
}
async function finish() {
	const controller = [...animations]
		.reverse()
		.find(
			(animation) =>
				animation.playState !== "finished" &&
				(animation.node.classList.contains("activity-status-words") ||
					animation.node.classList.contains("activity-status-label")),
		);
	expect(controller).toBeDefined();
	await act(() => controller?.finish());
}
afterEach(async () => {
	await act(() => root?.unmount());
	host?.remove();
	animations.length = 0;
	locale.language = "en";
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

it.each([
	[500, 333],
	[1000, 540],
])("uses doubled density at %ipx, bounded to %i dots", async (width, count) => {
	mount();
	vi.spyOn(animation, "SHOW_PARTICLES", "get").mockReturnValue(true);
	mockFieldWidth(width);
	await render(item("read"));
	expect(host?.querySelectorAll(".status-particles circle")).toHaveLength(count);
});

it.each([
	[0, 1],
	[108, 390],
	[216, 780],
])("reveals %ipx of visible text at 277px/s in %ims", async (width, duration) => {
	mount();
	const measure = vi.mocked(Element.prototype.getBoundingClientRect).getMockImplementation();
	assert(measure, "Missing rectangle mock");
	vi.mocked(Element.prototype.getBoundingClientRect).mockImplementation(function (this: Element) {
		const rect = measure.call(this);
		return this.classList.contains("activity-status-words") ? { ...rect, width, right: width } : rect;
	});
	await render(item("read"));
	expect(animations[0]?.timing).toMatchObject({ duration, easing: "linear" });
});

it("keeps only the newest candidate until the text sweep ends, independent of the remaining row width", async () => {
	mount();
	await render(item("read"));
	expect(text()).toBe("Reviewing relevant content");
	expect(animations[0]?.timing).toMatchObject({ duration: 650, easing: "linear" });
	await render(item("write"));
	await render(item("webfetch"));
	expect(text()).toBe("Reviewing relevant content");
	expect(animations).toHaveLength(1);
	await finish();
	expect(host?.querySelector(".status-particles")).toBeNull();
	expect(animations).toHaveLength(2);
	expect(animations[1]?.timing.duration).toBe(3148);
	expect(animations[1]?.frames).toEqual([
		{ backgroundPosition: "-160px 0, 0 0" },
		{ backgroundPosition: "180px 0, 0 0" },
	]);
	await render(item("todo"));
	expect(text()).toBe("Reviewing relevant content");
	expect(animations).toHaveLength(2);
	await finish();
	expect(text()).toBe("Editing TODO content");
	expect(animations.at(-1)?.timing.duration).toBe(650);
});

it("keeps the optional particle tracks synchronized with the text sweep", async () => {
	mount();
	vi.spyOn(animation, "SHOW_PARTICLES", "get").mockReturnValue(true);
	mockFieldWidth(40);
	await render(item("read"));
	await finish();
	const tracks = animations.slice(-3);
	expect(tracks.map((a) => a.timing.duration)).toEqual([3593, 3593, 3593]);
	expect(new Set(tracks.map((a) => a.startTime)).size).toBe(1);
});

it("does not re-enter when different tools resolve to the same text", async () => {
	mount();
	await render(item("read"));
	await finish();
	await render(item("grep"));
	await finish();
	expect(text()).toBe("Reviewing relevant content");
	expect(animations.filter((a) => a.node.classList.contains("activity-status-words"))).toHaveLength(1);
});

it("uses actual execution time and withdraws a waiting candidate before it can enter", async () => {
	vi.useFakeTimers();
	vi.setSystemTime(1000);
	mount();
	await render(item("codemode", { startedAt: 1000 }));
	await finish();
	await act(() => vi.advanceTimersByTime(10001));
	expect(text()).toBe("Running a command");
	await render(item("codemode", { startedAt: 1000, endedAt: 11002, state: "done" }));
	await finish();
	expect(text()).not.toBe("Waiting for the command to finish");
});

it("rechecks elapsed execution time on focus even before a throttled deadline fires", async () => {
	vi.useFakeTimers();
	vi.setSystemTime(1000);
	mount();
	await render(item("codemode", { startedAt: 1000 }));
	await finish();
	vi.setSystemTime(11001);
	await act(() => window.dispatchEvent(new Event("focus")));
	await finish();
	expect(text()).toBe("Waiting for the command to finish");
});

it("only promotes sustained thinking after a complete pass without a running tool", async () => {
	mount();
	await render(item("read"));
	await finish();
	await render(item("read", { state: "done", endedAt: 10 }, true));
	await finish();
	expect(text()).toBe("Reviewing relevant content");
	await finish();
	expect(text()).toBe("Thinking");
});

it.each(["done", "running"] as const)(
	"committed %s tool remains the thinking fallback across message boundaries",
	async (state) => {
		mount();
		const before = { ...emptyTranscript(), agentActive: true };
		before.messages = [
			{
				kind: "assistant",
				id: "previous",
				text: "",
				thinking: "",
				timestamp: 0,
				tools: [{ ...item("read").tools[0]!, state }],
			},
		];
		const draw = async (input: typeof before) => {
			const row = buildChatRows(input, "session").find((row) => row.kind === "metaGroup");
			if (row?.kind !== "metaGroup") throw Error("Missing actual group");
			await act(() => root?.render(<MetaGroup items={row.items} working />));
		};
		await draw(before);
		await finish();
		let input = before;
		for (const event of [
			{ type: "message_start", message: { role: "assistant", content: [] } },
			{
				type: "message_update",
				assistantMessageEvent: {
					type: "thinking_start",
					contentIndex: 0,
					partial: { content: [{ type: "thinking", thinking: "" }] },
				},
			},
			{
				type: "message_update",
				assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "reason" },
			},
		])
			input = reduceEvent(input, event as AgentSessionEvent);
		await draw(input);
		await finish();
		expect(text()).toBe("Reviewing relevant content");
		await finish();
		expect(text()).toBe(state === "running" ? "Reviewing relevant content" : "Thinking");
	},
);

it("switches current and candidate language without prematurely consuming the candidate", async () => {
	mount();
	await render(item("read"));
	await finish();
	await render(item("write"));
	locale.language = "zh";
	await render(item("write"));
	expect(text()).toBe("正在查看相关内容");
	await finish();
	expect(text()).toBe("正在编辑相关文件");
});

it.each([
	["en", "Running a command", "Waiting for the command to finish"],
	["zh", "正在执行命令", "正在等待命令执行完成"],
])(
	"%s command threshold and a new same-name call use independent clocks",
	async (language, running, waiting) => {
		vi.useFakeTimers();
		vi.setSystemTime(1000);
		vi.spyOn(window, "matchMedia").mockReturnValue({
			matches: true,
			addEventListener() {},
			removeEventListener() {},
		} as unknown as MediaQueryList);
		locale.language = language;
		mount();
		await render(item("codemode", { startedAt: 1000 }));
		await act(() => vi.advanceTimersByTime(9999));
		expect(text()).toBe(running);
		await act(() => vi.advanceTimersByTime(1));
		expect(text()).toBe(running);
		await act(() => vi.advanceTimersByTime(1));
		expect(text()).toBe(waiting);
		await render(item("codemode", { key: "next", id: "next", startedAt: Date.now() }));
		expect(text()).toBe(running);
		await act(() => vi.advanceTimersByTime(10000));
		expect(text()).toBe(running);
		await act(() => vi.advanceTimersByTime(1));
		expect(text()).toBe(waiting);
	},
);

it.each([
	["en", "reduced", "Reviewing relevant content", "Thinking", "Editing relevant files"],
	["zh", "reduced", "正在查看相关内容", "正在思考", "正在编辑相关文件"],
	["en", "unsupported", "Reviewing relevant content", "Thinking", "Editing relevant files"],
	["zh", "unsupported", "正在查看相关内容", "正在思考", "正在编辑相关文件"],
])(
	"%s static %s promotes thinking without waiting for animation",
	async (language, mode, reading, thinking, editing) => {
		locale.language = language;
		if (mode === "reduced")
			vi.spyOn(window, "matchMedia").mockReturnValue({
				matches: true,
				addEventListener() {},
				removeEventListener() {},
			} as unknown as MediaQueryList);
		mount();
		const descriptor = Object.getOwnPropertyDescriptor(Element.prototype, "animate");
		assert(descriptor, "Missing animation descriptor");
		if (mode === "unsupported")
			Object.defineProperty(Element.prototype, "animate", { ...descriptor, value: undefined });
		try {
			await render(item("read"), { viewKey: "old" });
			await render(item("read", {}, true), { viewKey: "old" });
			expect(text()).toBe(reading);
			await render(item("read", { state: "done", endedAt: 1 }, true), { viewKey: "old" });
			expect(text()).toBe(thinking);
			await render(item("read", { state: "done", endedAt: 1 }, true), { viewKey: "new" });
			expect(text()).toBe(thinking);
			await render(item("write"), { viewKey: "new" });
			expect(text()).toBe(editing);
			expect(animations).toHaveLength(0);
		} finally {
			if (mode === "unsupported") Object.defineProperty(Element.prototype, "animate", descriptor);
		}
	},
);

it("ignores old playback completion after switching scope", async () => {
	mount();
	await render(item("read"), { viewKey: "old" });
	const old = animations[0];
	await render(item("write"), { viewKey: "new" });
	expect(text()).toBe("Editing relevant files");
	await act(() => old?.finish());
	expect(text()).toBe("Editing relevant files");
});

it.each(["entry", "pass"])("keeps %s playing while visible but unfocused", async (phase) => {
	mount();
	vi.spyOn(document, "hidden", "get").mockReturnValue(false);
	await render(item("read"));
	if (phase === "pass") await finish();
	const active = animations.slice(-1);
	vi.mocked(document.hasFocus).mockReturnValue(false);
	await act(() => window.dispatchEvent(new Event("blur")));
	expect(active.map((a) => a.playState)).toEqual(active.map(() => "running"));
	expect(host?.querySelector(".status-particles")).toBeNull();
	if (phase === "entry") await finish();
	await render(item("write"));
	await finish();
	expect(text()).toBe("Editing relevant files");
	expect(animations.at(-1)?.playState).toBe("running");
});

it("pauses only while hidden, resumes without focus and hides particles while expanded", async () => {
	vi.spyOn(animation, "SHOW_PARTICLES", "get").mockReturnValue(true);
	mount();
	await render(item("read"));
	await finish();
	const pass = animations.slice(-3);
	const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
	vi.mocked(document.hasFocus).mockReturnValue(false);
	await act(() => document.dispatchEvent(new Event("visibilitychange")));
	expect(pass.map((a) => a.playState)).toEqual(["paused", "paused", "paused"]);
	hidden.mockReturnValue(false);
	await act(() => document.dispatchEvent(new Event("visibilitychange")));
	expect(pass.map((a) => a.playState)).toEqual(["running", "running", "running"]);
	expect(new Set(pass.map((a) => a.startTime)).size).toBe(1);
	const summary = host?.querySelector("summary");
	const particles = host?.querySelector<SVGElement>(".status-particles");
	await act(async () => {
		summary?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
		await Promise.resolve();
	});
	expect(particles?.style.visibility).toBe("hidden");
	expect(pass.map((a) => a.playState)).toEqual(["running", "paused", "paused"]);
	await act(async () => {
		summary?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
		await Promise.resolve();
	});
	expect(particles?.style.visibility).toBe("");
	expect(pass.map((a) => a.playState)).toEqual(["running", "running", "running"]);
});

it("applies reduced motion during playback and ignores its old completion", async () => {
	let onChange: (() => void) | undefined;
	const media = {
		matches: false,
		addEventListener: (_: string, fn: () => void) => {
			onChange = fn;
		},
		removeEventListener() {},
	};
	vi.spyOn(window, "matchMedia").mockReturnValue(media as unknown as MediaQueryList);
	mount();
	await render(item("read"));
	const old = animations[0];
	await render(item("write"));
	media.matches = true;
	await act(() => onChange?.());
	expect(text()).toBe("Editing relevant files");
	expect(old?.cancel).toHaveBeenCalled();
	await act(() => old?.finish());
	expect(text()).toBe("Editing relevant files");
});

it("immediately settles and cancels playback even during entry", async () => {
	mount();
	await render(item("read"));
	const old = animations[0];
	await render(item("read", { state: "done", endedAt: 1 }), { working: false, endImmediately: true });
	expect(host?.querySelector(".status-particles")).toBeNull();
	expect(old?.cancel).toHaveBeenCalled();
	await act(() => old?.finish());
	expect(host?.querySelector(".status-particles")).toBeNull();
});

function liveCodeMode(rootId = "root") {
	let state = emptyTranscript();
	function send(event: unknown) {
		state = reduceEvent(state, event as AgentSessionEvent);
	}
	send({ type: "agent_start" });
	send({ type: "turn_start" });
	send({
		type: "message_end",
		message: {
			role: "assistant",
			content: [{ type: "toolCall", name: "codemode", id: rootId, arguments: {} }],
		},
	});
	send({ type: "tool_execution_start", toolName: "codemode", toolCallId: rootId, args: {} });
	return {
		start(id: string, command: string, parentToolCallId = rootId, toolName = "bash") {
			send({ type: "tool_execution_start", toolName, toolCallId: id, parentToolCallId, args: { command } });
		},
		end(id: string, isError = false) {
			send({
				type: "tool_execution_end",
				toolName: id === rootId ? "codemode" : "bash",
				toolCallId: id,
				isError,
				result: {},
			});
		},
		send,
		async show(viewKey = "live") {
			const row = buildChatRows(state, "live").findLast((r) => r.kind === "metaGroup");
			assert(row?.kind === "metaGroup");
			await act(() =>
				root?.render(
					<MetaGroup
						viewKey={viewKey}
						items={row.items}
						working={row.working}
						activeSubagent={row.activeSubagent}
					/>,
				),
			);
		},
	};
}

it("keeps the newest running child across duplicate starts, errors and late events", async () => {
	mount();
	const group = liveCodeMode();
	group.start("a", "rg pattern");
	group.start("b", "npm test");
	group.start("a", "rg pattern");
	await group.show();
	expect(text()).toBe("Running project tests");
	await finish();
	group.end("b", true);
	group.start("b", "npm test");
	group.start("x", "git push", "unrelated");
	await group.show();
	await finish();
	expect(text()).toBe("Searching code");
	group.start("c", "git diff");
	group.end("a");
	await group.show();
	await finish();
	await finish();
	expect(text()).toBe("Reviewing project changes");
	group.end("root", true);
	group.start("late", "git push");
	await group.show();
	await finish();
	await finish();
	expect(text()).toBe("Running a command");
});

it("restores original clocks for nested commands and their parent", async () => {
	vi.useFakeTimers();
	vi.setSystemTime(1000);
	vi.spyOn(window, "matchMedia").mockReturnValue({
		matches: true,
		addEventListener() {},
		removeEventListener() {},
	} as unknown as MediaQueryList);
	mount();
	const group = liveCodeMode();
	await act(() => vi.advanceTimersByTime(15000));
	group.start("a", "unknown");
	await group.show();
	expect(text()).toBe("Running a command");
	await act(() => vi.advanceTimersByTime(10000));
	expect(text()).toBe("Running a command");
	group.start("b", "cd project && npm test");
	group.start("image", "", "root", "show_image");
	await group.show();
	await act(() => vi.advanceTimersByTime(12000));
	expect(text()).toBe("Running project tests");
	group.end("b");
	await group.show();
	expect(text()).toBe("Waiting for the command to finish");
	group.start("c", "unknown");
	await group.show();
	expect(text()).toBe("Running a command");
	group.end("a");
	group.end("c");
	await group.show();
	expect(text()).toBe("Waiting for the command to finish");
});

it("keeps a derived chart card from masking later Code Mode activity", async () => {
	mount();
	const group = liveCodeMode();
	group.start("root/1", "", "root", "show_chart");
	group.start("root/2", "git diff");
	await group.show();
	expect(text()).toBe("Reviewing project changes");
});

it("drops old children on session and branch replacement and translates the active call", async () => {
	vi.spyOn(window, "matchMedia").mockReturnValue({
		matches: true,
		addEventListener() {},
		removeEventListener() {},
	} as unknown as MediaQueryList);
	mount();
	const first = liveCodeMode("old");
	first.start("a", "npm test");
	await first.show("first");
	expect(text()).toBe("Running project tests");
	locale.language = "zh";
	await first.show("first");
	expect(text()).toBe("正在运行项目测试");
	const next = liveCodeMode("current");
	next.start("b", "git push", "old");
	await next.show("replacement");
	expect(text()).toBe("正在执行命令");
	next.start("c", "rg --files");
	next.end("a");
	await next.show("replacement");
	expect(text()).toBe("正在查找文件");
});

it("rejects stale children when reconnecting to a replacement branch", async () => {
	mount();
	const events = createEventBoundary();
	let group = liveCodeMode();
	const old = events.beginSessionBaseline("live");
	const current = events.beginSessionBaseline("live");
	const child = {
		type: "tool_execution_start",
		toolName: "bash",
		parentToolCallId: "root",
		toolCallId: "old",
		args: { command: "git push" },
	};
	events.acceptSessionEvent("live", 7, child, () => group.send(child));
	events.finishSessionBaseline("live", current, 8, () => {
		group = liveCodeMode();
		group.start("current", "rg --files");
	});
	events.finishSessionBaseline("live", old, 3, () => {
		group = liveCodeMode("stale");
	});
	events.acceptSessionEvent("live", 8, child, () => group.send(child));
	await group.show();
	expect(text()).toBe("Finding files");
});
it("a later subagent takes priority over a running Code Mode child", async () => {
	mount();
	const group = liveCodeMode();
	group.start("a", "npm test");
	group.send({
		type: "message_end",
		message: {
			role: "assistant",
			content: [
				{ type: "toolCall", name: "codemode", id: "root", arguments: {} },
				{ type: "toolCall", name: "subagent", id: "sub", arguments: { agent: "worker", task: "inspect" } },
			],
		},
	});
	group.send({
		type: "tool_execution_start",
		toolName: "subagent",
		toolCallId: "sub",
		args: { agent: "worker", task: "inspect" },
	});
	await group.show();
	expect(text()).toBe("Dispatching subagent tasks");
});

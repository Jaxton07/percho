// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const pi = vi.hoisted(() => ({
	uiPluginsReadState: vi.fn(),
	uiPluginsWriteState: vi.fn(),
}));
vi.mock("../api", () => ({ getPi: () => pi }));

import { PluginNameContext, resetPluginStateForTests, usePluginState } from "./plugin-state";

let host: HTMLDivElement;
let root: Root;
let seen: { value: unknown; ready: boolean }[];
let setter: ReturnType<typeof usePluginState<unknown>>[1];
let setScale: ReturnType<typeof usePluginState<number>>[1];

function Probe({ stateKey }: { stateKey: string }) {
	const [value, set, ready] = usePluginState<unknown>(stateKey, { x: 0 });
	setter = set;
	seen.push({ value, ready });
	return null;
}

function ScaleProbe() {
	const [, set] = usePluginState("scale", 1);
	setScale = set;
	return null;
}

const render = (name: string | null, { stateKey = "offset", scaleName = name } = {}) =>
	act(() =>
		root.render(
			<>
				<PluginNameContext.Provider value={name}>
					<Probe stateKey={stateKey} />
				</PluginNameContext.Provider>
				<PluginNameContext.Provider value={scaleName}>
					<ScaleProbe />
				</PluginNameContext.Provider>
			</>,
		),
	);

beforeEach(() => {
	(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
	resetPluginStateForTests();
	pi.uiPluginsReadState.mockReset().mockResolvedValue({});
	pi.uiPluginsWriteState.mockReset().mockResolvedValue({ ok: true });
	seen = [];
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});
afterEach(() => {
	act(() => root.unmount());
	host.remove();
	vi.restoreAllMocks();
});

it("loads a saved value once per plugin and settles readiness", async () => {
	pi.uiPluginsReadState.mockResolvedValue({ offset: { x: -80 } });
	render("ds-whale-maid");
	expect(seen[0]).toEqual({ value: { x: 0 }, ready: false });
	await act(async () => {});
	expect(pi.uiPluginsReadState).toHaveBeenCalledExactlyOnceWith({ name: "ds-whale-maid" });
	expect(seen.at(-1)).toEqual({ value: { x: -80 }, ready: true });
});

it("updates immediately and batches all same-tick keys for a plugin with the latest value", async () => {
	render("ds-whale-maid");
	await act(async () => {});
	act(() => {
		setter({ x: 1 });
		setScale(2);
		setter((prev: { x: number }) => ({ x: prev.x + 2 }));
	});
	expect(seen.at(-1)?.value).toEqual({ x: 3 });
	expect(pi.uiPluginsWriteState).not.toHaveBeenCalled();
	await act(async () => {});
	expect(pi.uiPluginsWriteState).toHaveBeenCalledExactlyOnceWith({
		name: "ds-whale-maid",
		changes: [
			{ key: "offset", json: '{"x":3}' },
			{ key: "scale", json: "2" },
		],
	});

	const offsetRenders = seen.length;
	await act(async () => setScale(3));
	expect(pi.uiPluginsWriteState).toHaveBeenNthCalledWith(2, {
		name: "ds-whale-maid",
		changes: [{ key: "scale", json: "3" }],
	});
	expect(seen).toHaveLength(offsetRenders);
});

it("writes separate batches for different plugins in the same tick", async () => {
	render("ds-whale-maid", { scaleName: "another-plugin" });
	await act(async () => {
		setter(null);
		setScale(2);
	});
	expect(pi.uiPluginsWriteState.mock.calls).toEqual([
		[{ name: "ds-whale-maid", changes: [{ key: "offset", json: "null" }] }],
		[{ name: "another-plugin", changes: [{ key: "scale", json: "2" }] }],
	]);
	expect(seen.at(-1)?.value).toBeNull();
});

it("merges a local write with unrelated disk values when the first read resolves", async () => {
	let resolveRead!: (stored: Record<string, unknown>) => void;
	pi.uiPluginsReadState.mockReturnValue(new Promise((resolve) => (resolveRead = resolve)));
	render("ds-whale-maid");
	await act(async () => setter({ x: 5 }));
	expect(seen.at(-1)).toEqual({ value: { x: 5 }, ready: false });
	await act(async () => resolveRead({ offset: { x: -80 }, scale: 3 }));
	expect(seen.at(-1)).toEqual({ value: { x: 5 }, ready: true });
	await act(async () => setScale((value) => value + 1));
	expect(pi.uiPluginsWriteState).toHaveBeenLastCalledWith({
		name: "ds-whale-maid",
		changes: [{ key: "scale", json: "4" }],
	});
});

it("keeps a deletion ahead of a stale read even after its write has been sent", async () => {
	let resolveRead!: (stored: Record<string, unknown>) => void;
	pi.uiPluginsReadState.mockReturnValue(new Promise((resolve) => (resolveRead = resolve)));
	render("ds-whale-maid");
	await act(async () => {
		setter({ x: 9 });
		setter(undefined);
	});
	expect(pi.uiPluginsWriteState).toHaveBeenCalledExactlyOnceWith({
		name: "ds-whale-maid",
		changes: [{ key: "offset" }],
	});
	await act(async () => resolveRead({ offset: { x: -80 } }));
	expect(seen.at(-1)).toEqual({ value: { x: 0 }, ready: true });
});

it("shows the same normalized value it writes, without re-running serialization hooks", async () => {
	const toJSON = vi.fn(() => ({ when: new Date(0), callback: () => {} }));
	const json = '{"when":"1970-01-01T00:00:00.000Z"}';
	render("ds-whale-maid");
	await act(async () => setter({ toJSON }));
	expect(toJSON).toHaveBeenCalledOnce();
	expect(seen.at(-1)).toEqual({ value: JSON.parse(json), ready: true });
	expect(pi.uiPluginsWriteState).toHaveBeenCalledExactlyOnceWith({
		name: "ds-whale-maid",
		changes: [{ key: "offset", json }],
	});
});

it("rejects invalid keys and non-JSON values without changing the UI or writing IPC", async () => {
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	render("ds-whale-maid", { stateKey: "bad key" });
	const updater = vi.fn(() => 123);
	await act(async () => setter(updater));
	expect(updater).not.toHaveBeenCalled();

	render("ds-whale-maid");
	const circular: { self?: unknown } = {};
	circular.self = circular;
	await act(async () => {
		setter(circular);
		setter(Symbol());
		setter(1n);
	});
	expect(pi.uiPluginsWriteState).not.toHaveBeenCalled();
	expect(seen.at(-1)).toEqual({ value: { x: 0 }, ready: true });
	expect(warn).toHaveBeenCalledTimes(4);
});

it.each(["rejection", "failure response"])(
	"warns but retains the optimistic value on a write %s",
	async (failure) => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		if (failure === "rejection") pi.uiPluginsWriteState.mockRejectedValue(new Error("state value"));
		else pi.uiPluginsWriteState.mockResolvedValue({ ok: false, error: "state value" });
		render("ds-whale-maid");
		await act(async () => setter({ x: 3 }));
		expect(seen.at(-1)).toEqual({ value: { x: 3 }, ready: true });
		expect(warn).toHaveBeenCalledExactlyOnceWith("[ui-plugins] ds-whale-maid 保存状态失败");
	},
);

it("outside a plugin boundary it is a no-op and never touches IPC", async () => {
	render(null);
	await act(async () => setter({ x: 3 }));
	expect(seen.at(-1)).toEqual({ value: { x: 0 }, ready: true });
	expect(pi.uiPluginsReadState).not.toHaveBeenCalled();
	expect(pi.uiPluginsWriteState).not.toHaveBeenCalled();
});

it("a failed read still becomes ready with the fallback", async () => {
	pi.uiPluginsReadState.mockRejectedValue(new Error("state value"));
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	render("ds-whale-maid");
	await act(async () => {});
	expect(seen.at(-1)).toEqual({ value: { x: 0 }, ready: true });
	expect(warn).toHaveBeenCalledExactlyOnceWith("[ui-plugins] ds-whale-maid 读取状态失败");
});

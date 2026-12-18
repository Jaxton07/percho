// @vitest-environment happy-dom
import { buildChatRows, emptyTranscript, reduceEvent, type SessionEvent } from "@percho/shared";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { ChartCard } from "./chart/ChartCard";
import { mountChart } from "./chart/chart-engine";
import { MetaGroup } from "./MetaGroup";

vi.mock("thinking-orbs", () => ({ ThinkingOrb: () => null }));
vi.mock("../../i18n", () => ({
	useT: () => (key: string) => key,
	translate: (_language: string, key: string) => key,
	useI18nStore: { getState: () => ({ language: "en" }) },
}));
vi.mock("./chart/chart-engine", () => ({
	mountChart: vi.fn(() => ({ resize() {}, dispose() {}, updateTheme() {} })),
}));

const chart = {
	version: 1 as const,
	palette: "sky" as const,
	option: {
		title: { text: "First chart" },
		xAxis: { type: "category" as const, data: ["A", "B"] },
		yAxis: { type: "value" as const, name: "units" },
		series: [{ type: "line" as const, name: "Series", data: [0, -2] }],
	},
};
let root: ReturnType<typeof createRoot> | undefined;
let element: HTMLDivElement | undefined;
afterEach(async () => {
	await act(() => root?.unmount());
	element?.remove();
	vi.unstubAllGlobals();
});

it("projects successful charts outside collapsed details, even without body text", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			disconnect() {}
		},
	);
	element = document.createElement("div");
	document.body.append(element);
	root = createRoot(element);
	const state = emptyTranscript();
	state.messages = [
		{
			kind: "assistant",
			id: "message",
			text: "",
			thinking: "",
			timestamp: 1,
			tools: [
				{ key: "a", id: "a", name: "show_chart", args: "{}", output: "", state: "done", chart },
				{ key: "b", id: "b", name: "show_chart", args: "{}", output: "", state: "running", chart },
				{
					key: "c",
					id: "c",
					name: "show_chart",
					args: "{}",
					output: "",
					state: "done",
					chart: { ...chart, option: { ...chart.option, title: { text: "Second chart" } } },
				},
			],
		},
	];
	const row = buildChatRows(state, "session").find((item) => item.kind === "metaGroup");
	if (row?.kind !== "metaGroup") throw new Error("missing tool row");
	await act(async () => {
		root?.render(<MetaGroup items={row.items} working={false} />);
	});
	expect(element.textContent).toContain("First chart");
	expect(element.textContent).toContain("Second chart");
	expect(element.querySelectorAll('[role="img"]')).toHaveLength(2);
	expect(element.querySelector("details")?.open).toBe(false);
});

it("renders a chart produced by a nested live tool event", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			disconnect() {}
		},
	);
	element = document.createElement("div");
	document.body.append(element);
	root = createRoot(element);
	let state = emptyTranscript();
	const send = (type: string, fields: object = {}) => {
		state = reduceEvent(state, { type, ...fields } as SessionEvent);
	};
	const call = { id: "root", name: "codemode", arguments: {} };
	send("agent_start");
	send("message_update", {
		assistantMessageEvent: { type: "toolcall_start", contentIndex: 0, partial: { content: [call] } },
	});
	send("message_update", {
		assistantMessageEvent: { type: "toolcall_end", contentIndex: 0, toolCall: call },
	});
	send("tool_execution_start", { toolCallId: "root/1", toolName: "show_chart", args: {} });
	send("tool_execution_end", {
		toolCallId: "root/1",
		toolName: "show_chart",
		isError: false,
		result: { details: { chart } },
	});
	const row = buildChatRows(state, "session").find((item) => item.kind === "metaGroup");
	if (row?.kind !== "metaGroup") throw new Error("missing tool row");
	await act(async () => {
		root?.render(<MetaGroup items={row.items} working={false} />);
	});
	expect(element.textContent).toContain("First chart");
	expect(element.querySelectorAll('[role="img"]')).toHaveLength(1);
});

it("rejects damaged results and shows an empty state for all-null data", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	element = document.createElement("div");
	document.body.append(element);
	root = createRoot(element);
	const state = emptyTranscript();
	state.messages = [
		{
			kind: "assistant",
			id: "message",
			text: "",
			thinking: "",
			timestamp: 1,
			tools: [
				{
					key: "a",
					id: "a",
					name: "show_chart",
					args: "{}",
					output: "",
					state: "done",
					// The shared projection rejects the unknown version and leaves no chart.
					chart: undefined,
				},
				{
					key: "b",
					id: "b",
					name: "show_chart",
					args: "{}",
					output: "",
					state: "done",
					chart: {
						...chart,
						option: { ...chart.option, series: [{ type: "line", name: "Series", data: [null, null] }] },
					},
				},
			],
		},
	];
	const row = buildChatRows(state, "session").find((item) => item.kind === "metaGroup");
	if (row?.kind !== "metaGroup") throw new Error("missing tool row");
	vi.mocked(mountChart).mockClear();
	await act(async () => {
		root?.render(<MetaGroup items={row.items} working={false} />);
	});
	expect(element.textContent).toContain("tool.chart.empty");
	expect(element.textContent).toContain("tool.chart.displayError");
	expect(element.querySelector("details.error-note summary")?.textContent).toContain(
		"tool.chart.displayError",
	);
	expect(element.querySelectorAll('[role="img"]')).toHaveLength(0);
	expect(mountChart).not.toHaveBeenCalled();
});

it("disposes the view instance and observer on unmount", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const disconnect = vi.fn();
	const dispose = vi.fn();
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			disconnect = disconnect;
		},
	);
	element = document.createElement("div");
	document.body.append(element);
	root = createRoot(element);
	vi.mocked(mountChart).mockImplementationOnce(() => ({
		resize() {},
		dispose,
		updateTheme() {},
		setSelection() {},
	}));
	await act(async () => {
		root?.render(<ChartCard chart={chart} />);
	});
	await act(async () => {
		root?.unmount();
	});
	root = undefined;
	expect(dispose).toHaveBeenCalledOnce();
	expect(disconnect).toHaveBeenCalledOnce();
});

it("isolates a local drawing error from the completed tool", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			disconnect() {}
		},
	);
	element = document.createElement("div");
	document.body.append(element);
	root = createRoot(element);
	vi.mocked(mountChart).mockImplementationOnce(() => {
		throw new Error("canvas failed");
	});
	await act(async () => {
		root?.render(<ChartCard chart={chart} />);
	});
	await act(async () => {
		await vi.waitFor(() => expect(element?.textContent).toContain("tool.chart.displayError"));
	});
	expect(element.textContent).toContain("First chart");
	const card = element.querySelector<HTMLDetailsElement>("details.error-note");
	expect(card?.querySelector("summary")?.textContent).toContain("tool.chart.displayError");
	expect(card?.textContent).toContain("canvas failed");
	await act(async () => card?.querySelector<HTMLButtonElement>("button")?.click());
	expect(element.querySelector("details.error-note")).toBeNull();
});

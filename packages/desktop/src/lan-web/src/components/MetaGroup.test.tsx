// @vitest-environment happy-dom
import type { MetaItem, UIToolCall } from "@percho/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MetaGroup } from "./MetaGroup";

vi.mock("thinking-orbs", () => ({
	ThinkingOrb: ({
		paused,
		state,
		size,
		theme,
	}: {
		paused: boolean;
		state: string;
		size: number;
		theme: string;
	}) => <canvas data-paused={paused} data-preset={state} data-size={size} data-theme={theme} />,
}));

let host: HTMLDivElement;
let root: Root;
let hidden: boolean;

beforeEach(() => {
	hidden = false;
	vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});

afterEach(async () => {
	await act(() => root.unmount());
	host.remove();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

async function render(items: MetaItem[], working = true) {
	await act(() =>
		root.render(
			<MetaGroup
				items={items}
				working={working}
				endImmediately={!working}
				subagentCount={0}
				subagentActive={false}
				isDark
			/>,
		),
	);
}

const tool = (name: string, state: UIToolCall["state"]): UIToolCall => ({
	id: name,
	key: name,
	name,
	state,
	args: '{"path":"allowed detail"}',
	output: "some tool output",
});

it("publishes only the structured activity label and uses generic work when the kind is unknown", async () => {
	await render([]);
	expect(host.textContent).toBe("Working");
	await render([
		{ thinking: "", tools: [], activity: [{ id: "c0", kind: "thinking", text: "private thinking preview" }] },
	]);
	expect(host.textContent).toBe("Thinking");
	await render([
		{
			thinking: "",
			tools: [],
			activity: [{ id: "c1", kind: "tool", name: "unknown private name", args: "private tool preview" }],
		},
	]);
	expect(host.textContent).toBe("Working");
	await render([{ thinking: "", tools: [tool("read", "running")] }]);
	expect(host.textContent).toBe("Inspecting relevant content");
});

it("keeps the same status line when opening details and when a single tool reaches its terminal state", async () => {
	await render([{ thinking: "", tools: [tool("read", "running")] }]);
	const disclosure = host.querySelector("button");
	const dots = host.querySelector(".lan-meta-dots");
	const canvas = host.querySelector("canvas");
	expect(canvas?.dataset).toMatchObject({ preset: "connecting", size: "20", theme: "dark", paused: "false" });
	await act(() => disclosure?.click());
	expect(disclosure?.getAttribute("aria-expanded")).toBe("true");
	expect(host.textContent).toContain("allowed detail");
	expect(host.querySelector(".lan-meta-dots")).toBe(dots);
	expect(host.querySelector("canvas")).toBe(canvas);
	hidden = true;
	await act(() => {
		document.dispatchEvent(new Event("visibilitychange"));
	});
	expect(canvas?.dataset.paused).toBe("true");
	await render([{ thinking: "", tools: [tool("read", "done")] }], false);
	expect(host.querySelector("button")).toBe(disclosure);
	expect(host.querySelector("canvas")).toBeNull();
	expect(disclosure?.textContent).toBe("Read 1 file(s)");
	expect(disclosure?.getAttribute("aria-expanded")).toBe("true");
});

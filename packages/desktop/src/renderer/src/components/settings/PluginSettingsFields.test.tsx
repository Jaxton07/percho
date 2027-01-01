// @vitest-environment happy-dom
import type { UiPluginInfo } from "@percho/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PluginNameContext, resetPluginStateForTests, usePluginState } from "../../plugins/plugin-state";
import { PluginSettingsFields } from "./PluginSettingsFields";

const pi = vi.hoisted(() => ({
	uiPluginsReadState: vi.fn(),
	uiPluginsWriteState: vi.fn(),
}));
vi.mock("../../api", () => ({ getPi: () => pi }));

const plugin: UiPluginInfo = {
	name: "demo",
	slots: {},
	contributions: [],
	enabled: true,
	trusted: true,
	built: true,
	settings: [
		{ type: "range", key: "size", label: "Size", default: 48, min: 32, max: 80, step: 4 },
		{ type: "toggle", key: "animate", label: "Animation", default: true },
		{
			type: "select",
			key: "look",
			label: "Look",
			description: "Choose a look",
			default: "paw",
			options: [
				{ value: "paw", label: "Paw" },
				{ value: "star", label: "Star" },
			],
		},
	],
};

function Contribution() {
	const [size] = usePluginState("size", 48);
	return <output>{size}</output>;
}

let host: HTMLDivElement;
let root: Root;
function render(info = plugin, showContribution = false) {
	act(() =>
		root.render(
			<PluginNameContext.Provider value={info.name}>
				<PluginSettingsFields plugin={info} />
				{showContribution && <Contribution />}
			</PluginNameContext.Provider>,
		),
	);
}

beforeEach(() => {
	(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
	resetPluginStateForTests();
	pi.uiPluginsReadState.mockReset().mockResolvedValue({});
	pi.uiPluginsWriteState.mockReset().mockResolvedValue({ ok: true });
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});

afterEach(() => {
	act(() => root.unmount());
	host.remove();
});

function control<T extends Element>(selector: string): T {
	const element = host.querySelector<T>(selector);
	if (!element) throw new Error(`Missing control: ${selector}`);
	return element;
}

const slider = () => control<HTMLInputElement>('input[type="range"]');
const toggle = () => control<HTMLButtonElement>('[role="switch"]');
const select = () => control<HTMLSelectElement>("select");

it("waits for state, then displays saved values and falls back for incompatible state", async () => {
	pi.uiPluginsReadState.mockResolvedValue({ size: 52, animate: "false", look: "removed-look" });
	render();
	expect(slider().disabled).toBe(true);
	expect(toggle().disabled).toBe(true);
	expect(select().disabled).toBe(true);
	await act(async () => {});
	expect(slider().disabled).toBe(false);
	expect(slider().value).toBe("52");
	expect(slider().classList.contains("accent-ink")).toBe(true);
	expect(toggle().getAttribute("aria-checked")).toBe("true");
	expect(select().value).toBe("paw");
	expect(document.getElementById(select().getAttribute("aria-describedby") ?? "")?.textContent).toBe(
		"Choose a look",
	);
	expect([...host.querySelectorAll("label")].map((label) => label.control)).toEqual([
		slider(),
		toggle(),
		select(),
	]);
	expect(pi.uiPluginsReadState).toHaveBeenCalledExactlyOnceWith({ name: plugin.name });
	expect(pi.uiPluginsWriteState).not.toHaveBeenCalled();
});

it("writes typed values through the shared plugin state and updates a mounted contribution", async () => {
	render(plugin, true);
	await act(async () => {});
	await act(async () => {
		Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(slider(), "60");
		slider().dispatchEvent(new Event("input", { bubbles: true }));
		toggle().click();
		select().value = "star";
		select().dispatchEvent(new Event("change", { bubbles: true }));
	});
	expect(host.querySelector("output")?.textContent).toBe("60");
	expect(pi.uiPluginsWriteState).toHaveBeenCalledExactlyOnceWith({
		name: plugin.name,
		changes: [
			{ key: "size", json: "60" },
			{ key: "animate", json: "false" },
			{ key: "look", json: '"star"' },
		],
	});
});

it.each([{ enabled: false }, { trusted: false }, { invalidReason: "bad settings" }, { settings: [] }])(
	"does not mount state controls with %j",
	async (overrides) => {
		render({ ...plugin, ...overrides });
		await act(async () => {});
		expect(host.children).toHaveLength(0);
		expect(pi.uiPluginsReadState).not.toHaveBeenCalled();
	},
);

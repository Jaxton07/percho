// @vitest-environment happy-dom
import type { AvailableModel, ModelPrefs } from "@percho/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useLocalSettingsStore } from "../../stores/settings";
import { ModelPicker } from "./ModelPicker";

const { defaultModels, models, setCurrentModel, settingsActions } = vi.hoisted(() => {
	const defaultModels = ["standard", "extended", "preview", "short"].map((suffix) => ({
		provider: "test-provider",
		providerName: "Test Provider",
		id: `model-${suffix}`,
		label: suffix === "short" ? "Short model" : `gateway-${"long-model-name-".repeat(8)}${suffix}`,
		authed: true,
	}));
	return {
		defaultModels,
		models: [...defaultModels],
		setCurrentModel: vi.fn(),
		settingsActions: {
			setPinnedModels: vi.fn(async () => {}),
			setProviderDisplayOrder: vi.fn(async () => {}),
			setModelDisplayOrder: vi.fn(async () => {}),
		},
	};
});
vi.mock("../../stores/sessions", () => ({
	selectEnvironmentModels: (state: { models: AvailableModel[] }) => state.models,
	useSessionsStore: (
		selector: (state: { models: AvailableModel[]; setCurrentModel: typeof setCurrentModel }) => unknown,
	) => selector({ models, setCurrentModel }),
}));
vi.mock("../../hooks/use-session-state", () => ({
	useActiveModelInfo: () => models[0],
	useThinkingLevelState: () => ({ supported: ["off"], display: "off" }),
}));
vi.mock("../../i18n", () => ({ useT: () => (key: string) => key }));
vi.mock("./ThinkingSlider", () => ({ ThinkingSlider: () => null }));

let host: HTMLDivElement;
let root: Root;
beforeEach(async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.useFakeTimers();
	models.splice(0, models.length, ...defaultModels);
	setCurrentModel.mockClear();
	for (const action of Object.values(settingsActions)) action.mockReset().mockResolvedValue(undefined);
	useLocalSettingsStore.setState({ modelPrefs: null, ...settingsActions });
	// happy-dom has no layout; model the measured text width, not just the label length in production.
	vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(function (this: HTMLElement) {
		return this.matches("[data-model-key] > .truncate") ? (this.textContent?.length ?? 0) * 8 : 0;
	});
	vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(200);
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(() => root.render(<ModelPicker />));
	await act(() => host.querySelector("button")?.click());
});
afterEach(async () => {
	await act(() => root.unmount());
	host.remove();
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});
const rows = () => Array.from(host.querySelectorAll<HTMLButtonElement>("[data-model-key]"));
async function renderWith(nextModels: AvailableModel[], prefs: ModelPrefs | null) {
	await act(() => root.unmount());
	models.splice(0, models.length, ...nextModels);
	useLocalSettingsStore.setState({ modelPrefs: prefs });
	root = createRoot(host);
	await act(() => root.render(<ModelPicker />));
	await act(() => host.querySelector("button")?.click());
}
async function setSearch(value: string) {
	const input = host.querySelector("input");
	if (!input) throw new Error("Missing search input");
	await act(() => {
		Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
		input.dispatchEvent(new Event("input", { bubbles: true }));
	});
}
const tooltip = () => document.querySelector<HTMLSpanElement>('body > [role="tooltip"]');
const delay = async () => act(() => vi.advanceTimersByTime(300));
const key = async (value: string) =>
	act(() =>
		host
			.querySelector("input")
			?.dispatchEvent(new KeyboardEvent("keydown", { key: value, bubbles: true, cancelable: true })),
	);

it("applies saved order only to visible options and keeps the current model selected", async () => {
	await act(() =>
		useLocalSettingsStore.setState({
			modelPrefs: {
				hiddenModels: {},
				subagentModels: {},
				modelDisplayOrder: { "test-provider": ["model-short", "missing", "model-standard"] },
			},
		}),
	);
	expect(rows().map((row) => row.dataset.modelKey?.split("/").at(-1))).toEqual([
		"model-short",
		"model-standard",
		"model-extended",
		"model-preview",
	]);
	expect(models[0]?.id).toBe("model-standard");
	expect(setCurrentModel).not.toHaveBeenCalled();
	await key("Enter");
	expect(setCurrentModel).toHaveBeenCalledExactlyOnceWith("test-provider", "model-standard");
});

it("shows the full hovered label outside the scroll container without changing selection", async () => {
	const row = rows()[1];
	if (!row) throw new Error("Missing model row");
	await act(() => row.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })));
	expect(tooltip()?.style.visibility).toBe("hidden");
	await delay();
	expect(tooltip()?.textContent).toBe(models[1]?.label);
	expect(tooltip()?.style.visibility).toBe("visible");
	expect(row.getAttribute("aria-describedby")).toBe(tooltip()?.id);
	expect(row.querySelector(".truncate")?.textContent).toBe(models[1]?.label);
	expect(setCurrentModel).not.toHaveBeenCalled();
	await act(() => row.click());
	expect(setCurrentModel).toHaveBeenCalledWith("test-provider", "model-extended");
	await act(() => row.dispatchEvent(new MouseEvent("mouseout", { bubbles: true })));
	expect(tooltip()).toBeNull();
});

it("follows keyboard highlights and focus, and Escape dismisses it", async () => {
	await key("ArrowDown");
	await delay();
	expect(tooltip()?.textContent).toBe(models[1]?.label);
	expect(host.querySelector("input")?.getAttribute("aria-describedby")).toBe(tooltip()?.id);
	await key("ArrowDown");
	await delay();
	expect(tooltip()?.textContent).toBe(models[2]?.label);
	await key("Enter");
	expect(setCurrentModel).toHaveBeenCalledWith("test-provider", "model-preview");
	await act(() => rows()[0]?.focus());
	await delay();
	expect(tooltip()?.textContent).toBe(models[0]?.label);
	await act(() => rows()[0]?.blur());
	expect(tooltip()).toBeNull();
	await key("ArrowUp");
	await delay();
	expect(tooltip()).not.toBeNull();
	await key("Escape");
	expect(tooltip()).toBeNull();
	expect(rows()).toHaveLength(0);
});

it.each(["mouseout", "focusout"])(
	"keeps the keyboard hint when a different row receives %s",
	async (eventType) => {
		const row = rows()[0];
		if (!row) throw new Error("Missing model row");
		await act(() => row.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })));
		await delay();
		expect(tooltip()?.textContent).toBe(models[0]?.label);
		await key("ArrowDown");
		await delay();
		const hint = tooltip();
		expect(hint?.textContent).toBe(models[1]?.label);
		await act(() => {
			row.dispatchEvent(
				eventType === "mouseout"
					? new MouseEvent(eventType, { bubbles: true })
					: new FocusEvent(eventType, { bubbles: true }),
			);
		});
		expect(tooltip()).toBe(hint);
		expect(tooltip()?.style.visibility).toBe("visible");
		expect(host.querySelector("input")?.getAttribute("aria-describedby")).toBe(hint?.id);
	},
);

it("clears stale hints on search, scrolling, and closing", async () => {
	await key("ArrowDown");
	await delay();
	const input = host.querySelector("input");
	if (!input) throw new Error("Missing search input");
	await act(() => {
		Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "preview");
		input.dispatchEvent(new Event("input", { bubbles: true }));
	});
	expect(rows()).toHaveLength(1);
	expect(tooltip()).toBeNull();
	await key("ArrowDown");
	await delay();
	expect(tooltip()?.textContent).toBe(models[2]?.label);
	await act(() => rows()[0]?.dispatchEvent(new WheelEvent("wheel", { bubbles: true })));
	expect(tooltip()).toBeNull();
	await key("ArrowDown");
	await act(() => document.body.dispatchEvent(new Event("pointerdown", { bubbles: true })));
	await delay();
	expect(tooltip()).toBeNull();
});

it("does not describe or show an untruncated short name on hover, keyboard highlight, or focus", async () => {
	const row = rows()[3];
	if (!row) throw new Error("Missing short model row");
	await key("ArrowDown");
	await delay();
	expect(tooltip()).not.toBeNull();
	await act(() => row.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })));
	await delay();
	expect(tooltip()).toBeNull();
	expect(row.hasAttribute("aria-describedby")).toBe(false);
	expect(host.querySelector("input")?.hasAttribute("aria-describedby")).toBe(false);
	await key("ArrowUp");
	await delay();
	expect(tooltip()?.textContent).toBe(models[2]?.label);
	await key("ArrowDown");
	await delay();
	expect(tooltip()).toBeNull();
	await act(() => row.focus());
	await delay();
	expect(tooltip()).toBeNull();
	expect(row.hasAttribute("aria-describedby")).toBe(false);
	await act(() => row.click());
	expect(setCurrentModel).toHaveBeenCalledWith("test-provider", "model-short");
});

it.each([199, 200])("uses actual overflow, not name length (text width %s, available 200)", async (width) => {
	const row = rows()[1];
	const label = row?.querySelector<HTMLElement>(".truncate");
	if (!row || !label) throw new Error("Missing long model label");
	const measuredWidth = vi.spyOn(label, "scrollWidth", "get").mockReturnValue(width);
	await act(() => row.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })));
	await delay();
	expect(tooltip()).toBeNull();
	expect(row.hasAttribute("aria-describedby")).toBe(false);
	await act(() => row.focus());
	await delay();
	expect(tooltip()).toBeNull();
	await key("ArrowUp");
	await key("ArrowDown");
	await delay();
	expect(tooltip()).toBeNull();
	expect(host.querySelector("input")?.hasAttribute("aria-describedby")).toBe(false);
	measuredWidth.mockReturnValue(201);
	await key("ArrowUp");
	await key("ArrowDown");
	await delay();
	expect(tooltip()?.textContent).toBe(models[1]?.label);
});

it("flips and clamps the hint at viewport edges, wrapping even unbroken labels", async () => {
	vi.stubGlobal("innerWidth", 320);
	vi.stubGlobal("innerHeight", 240);
	vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
		return this.getAttribute("role") === "tooltip"
			? new DOMRect(0, 0, 280, 80)
			: new DOMRect(200, 210, 110, 24);
	});
	await key("ArrowDown");
	await delay();
	const hint = tooltip();
	expect(hint?.style.left).toBe("30px");
	expect(hint?.style.top).toBe("126px");
	expect(hint?.className).toContain("[overflow-wrap:anywhere]");
	expect(hint?.className).toContain("whitespace-normal");
	vi.stubGlobal("innerWidth", 300);
	await act(() => window.dispatchEvent(new Event("resize")));
	expect(hint?.style.left).toBe("14px");
});

it.each([
	{
		name: "single unique target in third provider",
		query: "target",
		expectedFiltered: ["gw-3/gamma"],
	},
	{
		name: "multiple same-name groups kept after filtering",
		query: "shared",
		expectedFiltered: ["gw-1/alpha", "gw-2/beta"],
	},
])(
	"reconciles same-display-name provider groups without stale/duplicate rows or key warnings ($name)",
	async ({ query, expectedFiltered }) => {
		const sameNameModels: AvailableModel[] = [
			{
				provider: "gw-1",
				providerName: "Gateway",
				id: "alpha",
				label: "Shared Alpha",
				authed: true,
			},
			{
				provider: "gw-2",
				providerName: "Gateway",
				id: "beta",
				label: "Shared Beta",
				authed: true,
			},
			{
				provider: "gw-3",
				providerName: "Other Gateway",
				id: "gamma",
				label: "Unique Gamma Target",
				authed: true,
			},
		];
		const allKeys = ["gw-1/alpha", "gw-2/beta", "gw-3/gamma"];
		const rowKeys = () => rows().map((el) => el.getAttribute("data-model-key"));
		const consoleError = vi.spyOn(console, "error");

		await act(() => root.unmount());
		models.splice(0, models.length, ...sameNameModels);
		root = createRoot(host);
		await act(() => root.render(<ModelPicker />));
		await act(() => host.querySelector("button")?.click());

		expect(rowKeys()).toEqual(allKeys);

		const input = host.querySelector("input");
		if (!input) throw new Error("Missing search input");
		await act(() => {
			Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, query);
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
		expect(rowKeys()).toEqual(expectedFiltered);

		const clearButton = input.parentElement?.querySelector<HTMLButtonElement>("button");
		if (!clearButton) throw new Error("Missing clear search button");
		await act(() => clearButton.click());
		expect(input.value).toBe("");
		expect(rowKeys()).toEqual(allKeys);
		expect(consoleError).not.toHaveBeenCalled();
	},
);

const multiProviderModels: AvailableModel[] = [
	{ provider: "p1", providerName: "Provider One", id: "m1", label: "P1 M1", authed: true },
	{ provider: "p1", providerName: "Provider One", id: "m2", label: "P1 M2", authed: true },
	{ provider: "p2", providerName: "Provider Two", id: "m2", label: "P2 M2", authed: true },
];

it("shows pinned models in a top pinned group with provider subtext and hides them from provider groups", async () => {
	const consoleError = vi.spyOn(console, "error");
	await renderWith(multiProviderModels, {
		hiddenModels: {},
		subagentModels: {},
		pinnedModels: ["p2/m2", "p1/m1"],
	});
	expect(rows().map((row) => row.dataset.modelKey)).toEqual(["p2/m2", "p1/m1", "p1/m2"]);
	const headers = Array.from(host.querySelectorAll<HTMLElement>("[data-model-group]"));
	expect(headers.map((header) => header.dataset.modelGroup)).toEqual(["pinned", "p1"]);
	expect(headers[0]?.textContent).toBe("composer.modelPinnedGroup");
	expect(headers[1]?.textContent).toBe("Provider One");
	const providers = Array.from(host.querySelectorAll<HTMLElement>("[data-model-provider]"));
	expect(providers.map((item) => item.textContent)).toEqual(["Provider Two", "Provider One"]);
	expect(providers.every((item) => item.className.includes("text-ink-faint"))).toBe(true);
	// 置顶模型不在原分组重复，同 id 跨服务商的 DOM 键也不重复
	const keys = rows().map((row) => row.dataset.modelKey);
	expect(new Set(keys).size).toBe(keys.length);
	expect(consoleError).not.toHaveBeenCalled();
});

it("keeps keyboard navigation in display order across pinned and provider rows without skipping", async () => {
	await renderWith(multiProviderModels, {
		hiddenModels: {},
		subagentModels: {},
		pinnedModels: ["p2/m2", "p1/m1"],
	});
	const active = () => rows().find((row) => row.classList.contains("bg-hover"))?.dataset.modelKey;
	expect(rows().map((row) => row.dataset.modelKey)).toEqual(["p2/m2", "p1/m1", "p1/m2"]);
	expect(rows().map((row) => row.dataset.modelKey)).toEqual(["p2/m2", "p1/m1", "p1/m2"]);
	// 当前模型是 models[0] = p1/m1，位于「常用」分组第二行
	expect(active()).toBe("p1/m1");
	await key("ArrowDown");
	expect(active()).toBe("p1/m2");
	await key("ArrowDown");
	expect(active()).toBe("p2/m2");
	await key("ArrowDown");
	expect(active()).toBe("p1/m1");
	await key("ArrowUp");
	expect(active()).toBe("p2/m2");
	await key("Enter");
	expect(setCurrentModel).toHaveBeenCalledExactlyOnceWith("p2", "m2");
});

it("toggles pin from the star without selecting the model or closing the picker", async () => {
	const star = host.querySelector<HTMLButtonElement>('[data-pin-toggle="test-provider/model-standard"]');
	if (!star) throw new Error("Missing pin toggle");
	expect(star.getAttribute("aria-label")).toBe("composer.modelPin");
	expect(star.className).toContain("opacity-0");
	await act(() => star.click());
	expect(settingsActions.setPinnedModels).toHaveBeenCalledExactlyOnceWith(["test-provider/model-standard"]);
	expect(setCurrentModel).not.toHaveBeenCalled();
	expect(host.querySelector("input")).not.toBeNull();

	await act(() =>
		useLocalSettingsStore.setState({
			modelPrefs: {
				hiddenModels: {},
				subagentModels: {},
				pinnedModels: ["test-provider/model-standard"],
			},
		}),
	);
	settingsActions.setPinnedModels.mockClear();
	const pinnedStar = host.querySelector<HTMLButtonElement>(
		'[data-pin-toggle="test-provider/model-standard"]',
	);
	if (!pinnedStar) throw new Error("Missing pinned toggle");
	expect(pinnedStar.getAttribute("aria-label")).toBe("composer.modelUnpin");
	expect(pinnedStar.className).toContain("opacity-100");
	await act(() => pinnedStar.click());
	expect(settingsActions.setPinnedModels).toHaveBeenCalledExactlyOnceWith([]);
	expect(setCurrentModel).not.toHaveBeenCalled();
	expect(host.querySelector("input")).not.toBeNull();
});

const pressKey = async (target: EventTarget, init: KeyboardEventInit) =>
	act(() => target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init })));
const dragWithKeyboard = async (handle: HTMLElement, direction: "ArrowDown" | "ArrowUp") => {
	await pressKey(handle, { key: " ", code: "Space" });
	await act(async () => {
		vi.advanceTimersByTime(1);
	});
	await pressKey(document, { key: direction, code: direction });
	await act(async () => {
		vi.advanceTimersByTime(1);
	});
	await pressKey(document, { key: " ", code: "Space" });
	await act(async () => {
		vi.advanceTimersByTime(1);
	});
};

it("saves pinned, provider, and per-provider model order when dragging in sort mode without selecting", async () => {
	const sortModels: AvailableModel[] = [
		{ provider: "p1", providerName: "Provider One", id: "m1", label: "P1 M1", authed: true },
		{ provider: "p1", providerName: "Provider One", id: "m2", label: "P1 M2", authed: true },
		{ provider: "p1", providerName: "Provider One", id: "m4", label: "P1 M4", authed: true },
		{ provider: "p2", providerName: "Provider Two", id: "m3", label: "P2 M3", authed: true },
		{ provider: "p2", providerName: "Provider Two", id: "m5", label: "P2 M5", authed: true },
	];
	await renderWith(sortModels, {
		hiddenModels: {},
		subagentModels: {},
		pinnedModels: ["p1/m1", "p2/m3"],
	});
	vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
		if (this.hasAttribute("data-model-sortable")) {
			const all = Array.from(host.querySelectorAll("[data-model-sortable]"));
			return new DOMRect(0, all.indexOf(this) * 30, 280, 24);
		}
		if (this.hasAttribute("data-provider-sortable")) {
			const all = Array.from(host.querySelectorAll("[data-provider-sortable]"));
			return new DOMRect(0, all.indexOf(this) * 120, 280, 100);
		}
		// 分组容器要能容纳行的移动范围（拖拽被限制在父元素内）
		return new DOMRect(0, 0, 280, 1000);
	});

	const toggle = host.querySelector<HTMLButtonElement>("[data-model-sort-toggle]");
	if (!toggle) throw new Error("Missing sort toggle");
	expect(toggle.getAttribute("aria-label")).toBe("composer.modelSortToggle");
	await act(() => toggle.click());
	expect(toggle.getAttribute("aria-label")).toBe("composer.modelSortDone");
	expect(toggle.getAttribute("aria-pressed")).toBe("true");

	// 排序态点击行不切换模型
	await act(() => rows()[0]?.click());
	expect(setCurrentModel).not.toHaveBeenCalled();

	const pinnedHandle = host.querySelector<HTMLElement>('[data-model-sort-handle="p1/m1"]');
	if (!pinnedHandle) throw new Error("Missing pinned drag handle");
	await dragWithKeyboard(pinnedHandle, "ArrowDown");
	expect(settingsActions.setPinnedModels).toHaveBeenCalledExactlyOnceWith(["p2/m3", "p1/m1"]);

	const providerHandle = host.querySelector<HTMLElement>('[data-provider-sort-handle="p1"]');
	if (!providerHandle) throw new Error("Missing provider drag handle");
	await dragWithKeyboard(providerHandle, "ArrowDown");
	expect(settingsActions.setProviderDisplayOrder).toHaveBeenCalledExactlyOnceWith(["p2", "p1"]);

	// p1 的完整模型顺序 [m1, m2, m4] 中把 m2 拖到 m4 之后（m1 已置顶仍保留在完整顺序里）
	const modelHandle = host.querySelector<HTMLElement>('[data-model-sort-handle="p1/m2"]');
	if (!modelHandle) throw new Error("Missing model drag handle");
	await dragWithKeyboard(modelHandle, "ArrowDown");
	expect(settingsActions.setModelDisplayOrder).toHaveBeenCalledExactlyOnceWith("p1", ["m1", "m4", "m2"]);
	expect(setCurrentModel).not.toHaveBeenCalled();
});

it("hides sort toggle and drag handles when search text is entered, and pauses the sort selection guard", async () => {
	const toggle = host.querySelector<HTMLButtonElement>("[data-model-sort-toggle]");
	if (!toggle) throw new Error("Missing sort toggle");
	await act(() => toggle.click());
	expect(host.querySelectorAll("[data-model-sort-handle]")).toHaveLength(defaultModels.length);
	expect(host.querySelectorAll("[data-provider-sort-handle]")).toHaveLength(1);

	await setSearch("preview");
	expect(host.querySelector("[data-model-sort-toggle]")).toBeNull();
	expect(host.querySelectorAll("[data-model-sort-handle]")).toHaveLength(0);
	expect(host.querySelectorAll("[data-provider-sort-handle]")).toHaveLength(0);
	expect(rows()).toHaveLength(1);
	await act(() => rows()[0]?.click());
	expect(setCurrentModel).toHaveBeenCalledExactlyOnceWith("test-provider", "model-preview");
});

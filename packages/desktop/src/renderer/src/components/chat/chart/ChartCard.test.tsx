// @vitest-environment happy-dom
import { validateChartRequest } from "@percho/shared";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { ChartCard } from "./ChartCard";
import { mountChart } from "./chart-engine";
import * as loader from "./chart-loader";

vi.mock("../../../i18n", () => ({ useT: () => (key: string) => key }));
vi.mock("./chart-engine", () => ({
	mountChart: vi.fn(() => ({ resize() {}, dispose() {}, updateTheme() {}, setSelection() {} })),
}));
const chart = {
	version: 1 as const,
	palette: "sky" as const,
	option: {
		legend: { selected: { Series: false } },
		xAxis: { type: "category" as const, data: ["A"] },
		yAxis: { type: "value" as const },
		series: [{ type: "line" as const, name: "Series", data: [1] }],
	},
};
let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;
afterEach(async () => {
	await act(() => root?.unmount());
	host?.remove();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});
async function render(children: ReactNode = <ChartCard chart={chart} />) {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			disconnect() {}
		},
	);
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () => root.render(children));
}
function button(label: string): HTMLButtonElement {
	const el = document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
	if (!el) throw new Error(`missing ${label}`);
	return el;
}
it("keeps renderer selection failures local and releases the failed instance", async () => {
	const dispose = vi.fn();
	vi.mocked(mountChart).mockImplementationOnce(() => ({
		resize() {},
		updateTheme() {},
		setSelection() {
			throw new Error("renderer selection failed");
		},
		dispose,
	}));
	await render(
		<>
			<ChartCard chart={chart} />
			<p>Neighboring message</p>
		</>,
	);
	await act(async () => host.querySelector<HTMLButtonElement>("button[aria-pressed]")?.click());
	expect(host.textContent).toContain("tool.chart.displayError");
	expect(host.textContent).toContain("Neighboring message");
	expect(dispose).toHaveBeenCalledTimes(1);
	await act(async () => host.querySelector<HTMLButtonElement>("button[aria-pressed]")?.click());
	expect(host.textContent).not.toContain("tool.chart.displayError");
	expect(host.querySelector('[role="img"]')).not.toBeNull();
	const next = { ...chart, option: { ...chart.option, title: { text: "Next chart" } } };
	await act(async () =>
		root.render(
			<>
				<ChartCard chart={next} />
				<p>Neighboring message</p>
			</>,
		),
	);
	expect(host.textContent).not.toContain("tool.chart.displayError");
	expect(host.querySelector('[role="img"]')).not.toBeNull();
});

it("provides a keyboard-operable legend shared with the enlarged view", async () => {
	await render();
	const legend = host.querySelector<HTMLButtonElement>("button[aria-pressed]");
	expect(legend?.textContent).toContain("Series");
	expect(legend?.getAttribute("aria-pressed")).toBe("false");
	await act(async () => legend?.click());
	expect(legend?.getAttribute("aria-pressed")).toBe("true");
	await act(async () => button("tool.chart.expand").click());
	const modal = document.querySelector('[role="dialog"]');
	const modalLegend = modal?.querySelector<HTMLButtonElement>("button[aria-pressed]");
	expect(modalLegend?.getAttribute("aria-pressed")).toBe("true");
	await act(async () => modalLegend?.click());
	await act(async () => button("tool.chart.close").click());
	expect(legend?.getAttribute("aria-pressed")).toBe("false");
});

it("keeps selection and the engine when a terminal snapshot repeats the same result", async () => {
	await render();
	await act(async () => host.querySelector<HTMLButtonElement>("button[aria-pressed]")?.click());
	const mounted = vi.mocked(mountChart).mock.calls.length;
	await act(async () => root.render(<ChartCard chart={structuredClone(chart)} />));
	expect(host.querySelector("button[aria-pressed]")?.getAttribute("aria-pressed")).toBe("true");
	expect(vi.mocked(mountChart).mock.calls.length).toBe(mounted);
});

it("resets temporary state when the chart source changes", async () => {
	await render();
	await act(async () => host.querySelector<HTMLButtonElement>("button[aria-pressed]")?.click());
	await act(async () => button("tool.chart.expand").click());
	const next = { ...chart, option: { ...chart.option, title: { text: "Other" } } };
	await act(async () => root.render(<ChartCard chart={next} />));
	expect(document.querySelector('[role="dialog"]')).toBeNull();
	expect(host.querySelector("button[aria-pressed]")?.getAttribute("aria-pressed")).toBe("false");
	expect(host.textContent).toContain("Other");
});

it("traps focus across the close button and legend", async () => {
	await render();
	await act(async () => button("tool.chart.expand").click());
	const modal = document.querySelector('[role="dialog"]');
	const legend = modal?.querySelector<HTMLButtonElement>("button[aria-pressed]");
	await act(async () =>
		document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true })),
	);
	expect(document.activeElement).toBe(legend);
	await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true })));
	expect(document.activeElement).toBe(button("tool.chart.close"));
});

it("recovers a chart after the engine fails to load", async () => {
	vi.spyOn(loader, "loadChartEngine").mockRejectedValueOnce(new Error("engine unavailable"));
	await render();
	const error = host.querySelector<HTMLDetailsElement>("details.error-note");
	expect(error?.textContent).toContain("engine unavailable");
	await act(async () => error?.querySelector<HTMLButtonElement>("button")?.click());
	expect(host.querySelector("details.error-note")).toBeNull();
	expect(host.querySelector('[role="img"]')).not.toBeNull();
});

it("does not mount a late engine after leaving the view", async () => {
	let resolve!: (value: typeof import("./chart-engine")) => void;
	const promise = new Promise<typeof import("./chart-engine")>((done) => {
		resolve = done;
	});
	vi.spyOn(loader, "loadChartEngine").mockReturnValue(promise);
	vi.mocked(mountChart).mockClear();
	await render();
	await act(async () => button("tool.chart.viewConfig").click());
	await act(async () => resolve({ mountChart }));
	expect(mountChart).not.toHaveBeenCalled();
	expect(host.querySelector("pre")).not.toBeNull();
});

it("shows subtext and updates palette colors on theme change", async () => {
	await render();
	await act(async () =>
		root.render(
			<ChartCard chart={{ ...chart, option: { ...chart.option, title: { subtext: "Details" } } }} />,
		),
	);
	expect(host.textContent).toContain("Details");
	const swatch = host.querySelector<HTMLElement>("button[aria-pressed] span");
	expect(swatch?.style.backgroundColor).toBe("#518EFF");
	await act(async () => {
		document.documentElement.dataset.theme = "dark";
	});
	expect(swatch?.style.backgroundColor).toBe("#83ACFF");
	await act(async () => {
		delete document.documentElement.dataset.theme;
	});
});

it("uses the accepted colors for line, bar, scatter and pie legends", async () => {
	await render();
	const options = [
		{
			...chart.option,
			legend: undefined,
			color: ["#123456"],
			series: [{ type: "line", name: "Line", data: [1] }],
		},
		{
			...chart.option,
			legend: undefined,
			series: [{ type: "bar", name: "Bar", data: [1], color: "#abcdef" }],
		},
		{
			xAxis: { type: "value" },
			yAxis: { type: "value" },
			series: [{ type: "scatter", name: "Scatter", data: [[1, 2]], itemStyle: { color: "#112233" } }],
		},
		{
			series: [
				{ type: "pie", name: "Pie", data: [{ name: "Slice", value: 1, itemStyle: { color: "#334455" } }] },
			],
		},
	];
	for (const [index, option] of options.entries()) {
		const result = validateChartRequest({ option: JSON.parse(JSON.stringify(option)), palette: "berry" });
		await act(async () => root.render(<ChartCard chart={result} />));
		const legend = host.querySelector<HTMLButtonElement>("button[aria-pressed]");
		expect(legend?.textContent).toContain(["Line", "Bar", "Scatter", "Slice"][index]);
		expect(legend?.querySelector<HTMLElement>("span")?.style.backgroundColor).toBe(
			["#123456", "#abcdef", "#112233", "#334455"][index],
		);
	}
});

it("shows and copies the same accepted parameters, with honest failure", async () => {
	const copy = vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("denied"));
	await render();
	expect(copy).not.toHaveBeenCalled();
	await act(async () => button("tool.chart.copy").click());
	expect(host.textContent).toContain("tool.chart.copyFailed");
	expect(host.querySelector("details.error-note summary")?.textContent).toContain("tool.chart.copyFailed");
	expect(button("tool.chart.viewChart")).toBeTruthy();
	expect(JSON.parse(host.querySelector("pre")?.textContent ?? "")).toEqual({
		option: chart.option,
		palette: "sky",
	});
	expect(JSON.parse(copy.mock.calls[0]?.[0] ?? "")).toEqual({ option: chart.option, palette: "sky" });
});
function deferredCopy() {
	let resolve!: () => void;
	let reject!: (reason: Error) => void;
	const promise = new Promise<void>((ok, fail) => {
		resolve = ok;
		reject = fail;
	});
	return { promise, resolve, reject };
}

it.each(["success", "failure"])("ignores a late %s from the previous chart", async (outcome) => {
	const pending = deferredCopy();
	vi.spyOn(navigator.clipboard, "writeText").mockReturnValue(pending.promise);
	await render();
	await act(async () => button("tool.chart.copy").click());
	const next = { ...chart, option: { ...chart.option, title: { text: "Other" } } };
	await act(async () => root.render(<ChartCard chart={next} />));
	await act(async () => {
		if (outcome === "success") pending.resolve();
		else pending.reject(new Error("denied"));
		await pending.promise.catch(() => {});
	});
	expect(host.querySelector('[role="status"]')).toBeNull();
	expect(host.querySelector("pre")).toBeNull();
	expect(button("tool.chart.viewConfig")).toBeTruthy();
});

it.each(["success", "failure"])(
	"only applies the latest copy receipt when the earlier one is %s",
	async (outcome) => {
		const first = deferredCopy();
		const second = deferredCopy();
		vi.spyOn(navigator.clipboard, "writeText")
			.mockReturnValueOnce(first.promise)
			.mockReturnValueOnce(second.promise);
		await render();
		await act(async () => button("tool.chart.copy").click());
		await act(async () => button("tool.chart.copy").click());
		await act(async () => {
			if (outcome === "success") second.reject(new Error("denied"));
			else second.resolve();
			await second.promise.catch(() => {});
		});
		await act(async () => {
			if (outcome === "success") first.resolve();
			else first.reject(new Error("denied"));
			await first.promise.catch(() => {});
		});
		expect(host.textContent).toContain(outcome === "success" ? "tool.chart.copyFailed" : "tool.chart.copied");
		expect(host.querySelector("pre") !== null).toBe(outcome === "success");
	},
);

it("ignores an older receipt while the latest copy is pending", async () => {
	const first = deferredCopy();
	const second = deferredCopy();
	vi.spyOn(navigator.clipboard, "writeText")
		.mockReturnValueOnce(first.promise)
		.mockReturnValueOnce(second.promise);
	await render();
	await act(async () => button("tool.chart.copy").click());
	await act(async () => button("tool.chart.copy").click());
	await act(async () => first.reject(new Error("denied")));
	expect(host.querySelector('[role="status"]')).toBeNull();
	expect(host.querySelector("pre")).toBeNull();
	await act(async () => second.resolve());
	expect(host.textContent).toContain("tool.chart.copied");
});

it("does not revive an old receipt after switching away and back", async () => {
	const pending = deferredCopy();
	vi.spyOn(navigator.clipboard, "writeText").mockReturnValue(pending.promise);
	await render();
	await act(async () => button("tool.chart.copy").click());
	const next = { ...chart, option: { ...chart.option, title: { text: "Other" } } };
	await act(async () => root.render(<ChartCard chart={next} />));
	await act(async () => root.render(<ChartCard chart={chart} />));
	await act(async () => pending.resolve());
	expect(host.querySelector('[role="status"]')).toBeNull();
});

it("ignores a copy receipt after unmount", async () => {
	const pending = deferredCopy();
	vi.spyOn(navigator.clipboard, "writeText").mockReturnValue(pending.promise);
	await render();
	await act(async () => button("tool.chart.copy").click());
	await act(() => root.unmount());
	await act(async () => {
		pending.reject(new Error("denied"));
		await pending.promise.catch(() => {});
	});
	root = createRoot(host);
	await act(async () => root.render(<ChartCard chart={chart} />));
	expect(host.querySelector('[role="status"]')).toBeNull();
	expect(host.querySelector("pre")).toBeNull();
});

it("shares transient legend selection with the enlarged view", async () => {
	const setSelection = vi.fn();
	vi.mocked(mountChart).mockImplementation(() => ({
		resize() {},
		dispose() {},
		updateTheme() {},
		setSelection,
	}));
	await render();
	const calls = vi.mocked(mountChart).mock.calls;
	const options = calls.at(-1)?.[2];
	if (!options) throw new Error("missing inline chart");
	expect(options).toEqual({ selected: { Series: false }, visiblePercentLabel: "tool.chart.visibleShare" });
	await act(async () => host.querySelector<HTMLButtonElement>("button[aria-pressed]")?.click());
	expect(setSelection).toHaveBeenCalledWith({ Series: true });
	await act(async () => button("tool.chart.expand").click());
	const modalOptions = calls.at(-1)?.[2];
	if (!modalOptions) throw new Error("missing enlarged chart");
	expect(modalOptions).toEqual({
		selected: { Series: true },
		visiblePercentLabel: "tool.chart.visibleShare",
	});
	await act(async () =>
		document.querySelector<HTMLButtonElement>('[role="dialog"] button[aria-pressed]')?.click(),
	);
	expect(setSelection).toHaveBeenCalledWith({ Series: false });
	await act(async () => button("tool.chart.close").click());
	expect(chart.option.legend.selected).toEqual({ Series: false });
});

it("keeps a zero-total pie copyable without drawing it", async () => {
	const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
	await render();
	const result = validateChartRequest({
		option: { series: [{ type: "pie", name: "Pie", data: [{ name: "A", value: 0 }] }] },
		palette: "sunny",
	});
	await act(async () => root.render(<ChartCard chart={result} />));
	expect(host.textContent).toContain("tool.chart.zeroPie");
	expect(host.querySelector('[role="img"]')).toBeNull();
	await act(async () => button("tool.chart.copy").click());
	expect(JSON.parse(copy.mock.calls[0]?.[0] ?? "")).toEqual({ option: result.option, palette: "sunny" });
});

it("copies successfully only on request and keeps the empty chart parameters available", async () => {
	const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
	await render();
	const empty = {
		...chart,
		option: { ...chart.option, series: [{ type: "line" as const, name: "Series", data: [null] }] },
	};
	await act(async () => root.render(<ChartCard chart={empty} />));
	expect(host.textContent).toContain("tool.chart.empty");
	expect(host.querySelector('[aria-label="tool.chart.expand"]')).toBeNull();
	await act(async () => button("tool.chart.copy").click());
	expect(host.textContent).toContain("tool.chart.copied");
	expect(JSON.parse(copy.mock.calls[0]?.[0] ?? "")).toEqual({ option: empty.option, palette: "sky" });
});

it("releases the enlarged instance on Escape without closing a higher dialog", async () => {
	const dispose = vi.fn();
	vi.mocked(mountChart).mockImplementation(() => ({
		resize() {},
		updateTheme() {},
		setSelection() {},
		dispose,
	}));
	await render();
	await act(async () => button("tool.chart.expand").click());
	const higher = document.createElement("div");
	higher.setAttribute("role", "dialog");
	const focus = document.createElement("button");
	higher.append(focus);
	document.body.append(higher);
	await act(async () => focus.focus());
	await act(async () => focus.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
	expect(document.querySelector('[aria-label="tool.chart.close"]')).not.toBeNull();
	higher.remove();
	await act(async () => button("tool.chart.close").focus());
	await act(async () =>
		document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
	);
	expect(document.querySelector('[aria-label="tool.chart.close"]')).toBeNull();
	await act(async () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
	expect(document.activeElement).toBe(button("tool.chart.expand"));
	expect(dispose).toHaveBeenCalledTimes(1);
});

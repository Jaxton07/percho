// @vitest-environment happy-dom
import { act, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { MermaidBlock } from "./MermaidBlock";

vi.mock("markstream-react", () => ({
	MermaidBlockNode: ({ onRenderError }: { onRenderError: (error: Error) => void }) => (
		<button type="button" onClick={() => onRenderError(new Error("render broke"))}>
			Render
		</button>
	),
	setCustomComponents: () => {},
	setDefaultI18nMap: () => {},
}));
vi.mock("../../i18n", () => ({
	useT: () => (key: string) => key,
	translate: (_language: string, key: string) => key,
	useI18nStore: { getState: () => ({ language: "en" }), subscribe: () => {} },
}));
let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;
afterEach(async () => {
	await act(() => root?.unmount());
	host?.remove();
	vi.unstubAllGlobals();
});
it("shows the rendering failure and preserves copyable source", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const copy = vi
		.spyOn(navigator.clipboard, "writeText")
		.mockRejectedValueOnce(new Error("denied"))
		.mockResolvedValue();
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	const props = { node: { code: "graph TD; A-->B", loading: true } } as ComponentProps<typeof MermaidBlock>;
	await act(async () => root.render(<MermaidBlock {...props} />));
	await act(async () => host.querySelector("button")?.click());
	const card = host.querySelector("details.error-note");
	expect(card?.querySelector("summary")?.textContent).toContain("mermaid.renderFailed");
	expect(card?.querySelector("pre")?.textContent).toContain("render broke");
	expect(card?.textContent).toContain("graph TD; A-->B");
	await act(async () => card?.querySelector<HTMLButtonElement>("button")?.click());
	expect(copy).toHaveBeenCalledWith("graph TD; A-->B");
	expect(card?.textContent).toContain("mermaid.copyFailed");
	expect(card?.textContent).toContain("graph TD; A-->B");
	await act(async () => card?.querySelector<HTMLButtonElement>("button")?.click());
	expect(card?.textContent).not.toContain("mermaid.copyFailed");
});

// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { ImagePreviewOverlay } from "./ImagePreview";

vi.mock("../../i18n", () => ({ useT: () => (key: string) => key }));
let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;
afterEach(async () => {
	await act(() => root?.unmount());
	host?.remove();
	vi.unstubAllGlobals();
});
it("distinguishes a failed image decode from waiting and closes normally", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const close = vi.fn();
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () =>
		root.render(<ImagePreviewOverlay image={{ mimeType: "image/png", data: "broken" }} onClose={close} />),
	);
	const img = document.querySelector<HTMLImageElement>("[data-image-preview] img");
	expect(img).not.toBeNull();
	await act(async () => img?.dispatchEvent(new Event("error")));
	expect(document.querySelector("[data-image-preview]")?.textContent).toContain("message.imageLoadError");
	expect(document.querySelector("[data-image-preview] .error-note-sev")).not.toBeNull();
	expect(document.querySelector("[data-image-preview]")?.textContent).not.toContain("message.imagePending");
	await act(async () => document.querySelector<HTMLButtonElement>("[data-image-preview]")?.click());
	expect(close).toHaveBeenCalledOnce();
});
it("zooms the selected image and resets zoom on navigation", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(() =>
		root.render(
			<ImagePreviewOverlay
				images={[
					{ mimeType: "image/png", data: "AQID" },
					{ mimeType: "image/png", data: "BAUG" },
				]}
				onClose={() => {}}
			/>,
		),
	);
	await act(() => {
		document.querySelector<HTMLElement>("[data-image-preview] img")?.click();
	});
	expect(document.querySelector("[data-image-preview] img")?.className).toContain("zoom-out");
	await act(() => {
		window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight" }));
	});
	expect(document.querySelector("[data-image-preview] img")?.className).not.toContain("zoom-out");
	expect(document.querySelector("[data-image-preview] img")?.getAttribute("src")).toContain("BAUG");
});

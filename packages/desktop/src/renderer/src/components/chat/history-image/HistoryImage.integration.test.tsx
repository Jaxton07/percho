// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { HistoryImage } from "./HistoryImage";
import { HistoryImageRootProvider } from "./history-image-root";
import { createThumbnailService } from "./history-image-service";

vi.mock("../../../i18n", () => ({ useT: () => (key: string) => key }));
let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;
afterEach(async () => {
	await act(() => root?.unmount());
	host?.remove();
	vi.unstubAllGlobals();
});
it("loads only inside the observed range and can recover from a worker failure", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	let intersect!: IntersectionObserverCallback;
	vi.stubGlobal(
		"IntersectionObserver",
		class {
			constructor(callback: IntersectionObserverCallback) {
				intersect = callback;
			}
			observe() {}
			unobserve() {}
			disconnect() {}
		},
	);
	let attempts = 0;
	class WorkerStub extends EventTarget {
		postMessage(request: { requestId: number }) {
			queueMicrotask(() =>
				this.dispatchEvent(
					new MessageEvent("message", {
						data: {
							requestId: request.requestId,
							ok: true,
							blob: new Blob(),
							width: 10,
							height: 10,
						},
					}),
				),
			);
		}
		terminate() {}
	}
	const service = createThumbnailService({
		createWorker: () => {
			if (attempts++ === 0) throw new Error("worker unavailable");
			return new WorkerStub() as unknown as Worker;
		},
		createObjectUrl: () => "blob:thumbnail",
		revokeObjectUrl: () => {},
	});
	const open = vi.fn();
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () =>
		root.render(
			<HistoryImageRootProvider root={host}>
				<HistoryImage
					image={{ mimeType: "image/png", data: "AQID" }}
					boxClass="h-16 w-16"
					imgClass="object-cover"
					alt="image"
					onOpen={open}
					service={service}
				/>
			</HistoryImageRootProvider>,
		),
	);
	const box = host.querySelector<HTMLElement>("[data-history-image]");
	if (!box) throw new Error("missing image box");
	expect(box.dataset.historyImage).toBe("idle");
	await act(async () =>
		intersect(
			[{ target: box, isIntersecting: true } as unknown as IntersectionObserverEntry],
			{} as IntersectionObserver,
		),
	);
	expect(box?.dataset.historyImage).toBe("error");
	expect(box?.className).toContain("h-16 w-16");
	await act(async () =>
		box?.querySelector<HTMLButtonElement>('button[aria-label="message.imageLoadError，image"]')?.click(),
	);
	expect(open).toHaveBeenCalledOnce();
	await act(async () =>
		box?.querySelector<HTMLButtonElement>('button[aria-label="message.imageRetry"]')?.click(),
	);
	expect(box?.dataset.historyImage).toBe("ready");
	expect(box?.querySelector("img")?.getAttribute("src")).toBe("blob:thumbnail");
});

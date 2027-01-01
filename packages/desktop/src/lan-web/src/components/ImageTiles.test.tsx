// @vitest-environment happy-dom
import { encodeLanImage, LAN_IMAGE_PLACEHOLDER } from "@percho/shared";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useLanStore } from "../store";
import { ImageTiles } from "./ImageTiles";

it("loads visible LAN thumbnails using bearer auth and revokes them when access changes", async () => {
	const data = encodeLanImage("fixture", "a".repeat(32));
	if (!data) throw new Error("Invalid fixture image marker");
	const images = [data, LAN_IMAGE_PLACEHOLDER, "https://other.example/image.png"].map((value) => ({
		data: value,
		mimeType: "image/png",
	}));
	const { token } = useLanStore.getState();
	const callbacks: Array<() => void> = [];
	const fetchImage = vi.fn(
		async () => new Response(new Uint8Array([1]), { headers: { "Content-Type": "image/png" } }),
	);
	const revoke = vi.spyOn(URL, "revokeObjectURL");
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.stubGlobal("fetch", fetchImage);
	vi.stubGlobal(
		"IntersectionObserver",
		class {
			constructor(callback: IntersectionObserverCallback) {
				callbacks.push(() =>
					callback(
						[{ isIntersecting: true } as IntersectionObserverEntry],
						this as unknown as IntersectionObserver,
					),
				);
			}
			observe() {}
			disconnect() {}
		},
	);
	const host = document.createElement("div");
	const root = createRoot(host);
	try {
		useLanStore.setState({ token: "fixture-only" });
		await act(async () => root.render(<ImageTiles images={images} attachment />));
		expect(host.querySelectorAll(".lan-image-tile")).toHaveLength(3);
		expect(fetchImage).not.toHaveBeenCalled();
		expect(callbacks).toHaveLength(1);
		await act(async () => callbacks[0]?.());
		expect(fetchImage).toHaveBeenCalledExactlyOnceWith(
			`/api/sessions/fixture/images/${"a".repeat(32)}`,
			expect.objectContaining({
				headers: { Authorization: "Bearer fixture-only" },
				cache: "no-store",
				mode: "same-origin",
				redirect: "error",
			}),
		);
		const url = host.querySelector("img")?.src;
		expect(url).toMatch(/^blob:/);
		await act(async () => useLanStore.setState({ token: "" }));
		expect(host.querySelector("img")).toBeNull();
		expect(revoke).toHaveBeenCalledWith(url);
	} finally {
		await act(async () => root.unmount());
		useLanStore.setState({ token });
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	}
});

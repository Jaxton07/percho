// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Markdown } from "./Markdown";

const api = vi.hoisted(() => ({
	platform: "darwin",
	webPreview: vi.fn(async () => null),
	prepareMedia: vi.fn(async ({ target }: { target: string }) => ({
		ready: true,
		url: "percho-media://resource/abc",
		mime: target.endsWith(".wav") ? "audio/wav" : target.endsWith(".png") ? "image/png" : "video/mp4",
		size: 10,
	})),
	mediaAction: vi.fn(async () => null),
}));
vi.mock("../../api", () => ({ getPi: () => api }));
let host: HTMLDivElement, root: ReturnType<typeof createRoot>;
beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});
afterEach(async () => {
	await act(() => root.unmount());
	host.remove();
	vi.clearAllMocks();
	vi.unstubAllGlobals();
});
async function show(text: string, streaming = false, isolated = false) {
	await act(async () =>
		root.render(
			<Markdown text={text} sessionId="test" cwd="/project" streaming={streaming} isolated={isolated} />,
		),
	);
}
it("keeps a completed media reference mounted as more prose arrives, without activating examples or observation", async () => {
	const text = "[Watch](./clip%201.mp4)\n\n";
	await show(text, true, true);
	await show("`[Watch](./clip.mp4)`");
	expect(api.prepareMedia).not.toHaveBeenCalled();
	await show(text);
	const v = host.querySelector("video");
	expect(v?.src).toContain("percho-media:");
	await show(`${text}more`, true);
	await show(`${text}more words`);
	expect(host.querySelector("video")).toBe(v);
	expect(api.prepareMedia).toHaveBeenCalledTimes(1);
});
it("plays a real audio element and pauses the video when audio starts", async () => {
	await show("[Watch](./clip.mp4)\n\n[Listen](./music.wav)");
	const v = host.querySelector("video"),
		a = host.querySelector("audio");
	expect(a).toBeTruthy();
	if (!v || !a) throw Error("Missing players");
	const stop = vi.spyOn(v, "pause");
	await act(() => {
		v.dispatchEvent(new Event("play"));
		a.dispatchEvent(new Event("play"));
	});
	expect(stop).toHaveBeenCalled();
});
it("jumps only to the explicitly linked video, separating gallery and seek actions", async () => {
	await show(
		"[00:02](./one.mp4#t=2)\n\n[Watch](./one.mp4)\n\n![frame](./frame.png) [00:02](./one.mp4#t=2)\n\n[Other](./two.mp4)",
	);
	const [one, two] = host.querySelectorAll("video");
	if (!one || !two) throw Error("Missing videos");
	Object.defineProperty(one, "duration", { value: 5 });
	const play = vi.spyOn(one, "play").mockResolvedValue();
	const jumps = host.querySelectorAll<HTMLButtonElement>("button[data-time]");
	expect(jumps.length).toBe(2);
	await act(() => {
		jumps[0]?.click();
	});
	expect(one.currentTime).toBe(2);
	expect(two.currentTime).toBe(0);
	expect(play).toHaveBeenCalledOnce();
});
it("renders external references by context and never loads third party data on focus", async () => {
	await show(
		"看看 [API](https://example.org/api) 文档。\n\n来源：[MDN](https://example.org/one)、[FAQ](https://example.org/two)\n\n[Percho](https://example.org/)",
	);
	expect(host.querySelectorAll(".media-sources a")).toHaveLength(2);
	expect(host.querySelectorAll(".media-card")).toHaveLength(1);
	await act(() => {
		host.querySelector<HTMLElement>(".media-inline")?.focus();
	});
	expect(document.querySelector("[role=dialog]")?.textContent).toContain("example.org");
	expect(api.webPreview).not.toHaveBeenCalledWith(expect.objectContaining({ load: true }));
});
it("associates identical absolute and relative file links without hiding a later standalone frame", async () => {
	const frame = "![frame](./frame.png) [00:02](/project/one.mp4#t=2)";
	await show(`[Watch](./one.mp4)\n\n${frame}\n\nNotes\n\n${frame}`);
	expect(host.querySelectorAll(".media-stills img")).toHaveLength(1);
	expect(host.querySelectorAll(".media-picture img")).toHaveLength(2);
	await show("[Watch](./one.mp4)\n\n[Duplicate](/project/one.mp4)\n\nSee [00:02](./one.mp4#t=2)");
	expect(host.querySelector("button[data-time]")).toBeNull();
});

// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { VideoPreviewCache } from "./video-preview";

let decoders: () => HTMLVideoElement[];
beforeEach(() => {
	const make = vi.spyOn(document, "createElement");
	decoders = () =>
		make.mock.results
			.map((result) => result.value)
			.filter((element): element is HTMLVideoElement => element instanceof HTMLVideoElement);
	vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
		drawImage: vi.fn(),
	} as unknown as CanvasRenderingContext2D);
	vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((done) => done(new Blob(["x"])));
	let index = 0;
	vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:preview-${++index}`);
	vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
});
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});
function sample(count = 4) {
	const v = decoders().at(-1);
	if (!v) throw Error("Missing decoder");
	Object.defineProperties(v, {
		duration: { value: 10 },
		videoWidth: { value: 320 },
		videoHeight: { value: 180 },
	});
	v.dispatchEvent(new Event("loadedmetadata"));
	for (let i = 0; i < count; i++) v.dispatchEvent(new Event("seeked"));
}
it.each([
	[2, 100],
	[10, 8],
])("evicts only idle previews in LRU order (count %i, bytes %i)", (limit, bytes) => {
	const cache = new VideoPreviewCache(limit, bytes);
	function add(key: string) {
		const leave = cache.subscribe(key, vi.fn(), `percho-media://resource/${key}`);
		sample();
		return leave;
	}
	const active = add("visible");
	add("a")?.();
	add("b")?.();
	cache.subscribe("a", vi.fn())?.();
	add("c")?.();
	expect(URL.revokeObjectURL).toHaveBeenCalledTimes(4);
	expect(cache.subscribe("b", vi.fn())).toBeUndefined();
	expect(cache.subscribe("a", vi.fn())).toBeTypeOf("function");
	expect(cache.subscribe("visible", vi.fn())).toBeTypeOf("function");
	expect(decoders()).toHaveLength(4);
	active?.();
});
it("shares one decoder and releases its ticket after the last frame even if its owner leaves", () => {
	const cache = new VideoPreviewCache();
	const leave = cache.subscribe("one", vi.fn(), "first");
	const second = vi.fn(),
		release = vi.fn();
	const finish = cache.subscribe("one", second, "another-ticket");
	expect(decoders()).toHaveLength(1);
	leave?.();
	cache.release("first", release);
	expect(release).not.toHaveBeenCalled();
	sample();
	expect(second.mock.calls.at(-1)?.[0].frames).toHaveLength(4);
	expect(release).toHaveBeenCalledOnce();
	finish?.();
	expect(cache.subscribe("different-session", vi.fn())).toBeUndefined();
});
it("discards partial previews and frees abandoned tickets without waiting for the full timeout", () => {
	vi.useFakeTimers();
	const cache = new VideoPreviewCache();
	const leave = cache.subscribe("clip", vi.fn(), "ticket");
	sample(1);
	leave?.();
	const release = vi.fn();
	cache.release("ticket", release);
	vi.advanceTimersByTime(610);
	expect(release).toHaveBeenCalledOnce();
	expect(URL.revokeObjectURL).toHaveBeenCalledOnce();
	expect(cache.subscribe("clip", vi.fn())).toBeUndefined();
	expect(decoders()[0]?.getAttribute("src")).toBeNull();
});

it("invalidates only the owner's cached frames and unfinished decodes", () => {
	const cache = new VideoPreviewCache();
	const leave = cache.subscribe("drop\0one", vi.fn(), "a");
	sample();
	leave?.();
	const keep = cache.subscribe("keep\0two", vi.fn(), "b");
	sample();
	keep?.();
	const watch = vi.fn();
	cache.subscribe("drop\0three", watch, "c");
	sample(1);
	cache.invalidate((id) => id === "drop");
	expect(URL.revokeObjectURL).toHaveBeenCalledTimes(5);
	expect(cache.subscribe("drop\0one", vi.fn())).toBeUndefined();
	expect(cache.subscribe("drop\0three", vi.fn())).toBeUndefined();
	expect(cache.subscribe("keep\0two", vi.fn())).toBeTypeOf("function");
});

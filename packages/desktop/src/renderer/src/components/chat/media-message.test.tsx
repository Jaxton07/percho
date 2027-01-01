// @vitest-environment happy-dom
import { environmentEntityKey, type UIToolCall } from "@percho/shared";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useSessionViewStore } from "../../stores/session-view";
import { SessionViewContext } from "../ui/DeferredDetails";
import { HistoryImageRootProvider } from "./history-image/history-image-root";
import { invalidateImageEnvironment } from "./history-image/image-lifetime";
import { Markdown } from "./Markdown";
import { MetaGroup } from "./MetaGroup";
import { SavedPictures } from "./media/MediaMessage";

const api = vi.hoisted(() => ({
	platform: "darwin",
	webPreview: vi.fn(async () => null),
	prepareMedia: vi.fn(async ({ target }: { target: string }) => ({
		url: "percho-media://resource/abc",
		version: target,
		mime:
			target.endsWith(".wav") || target.endsWith(".mp3")
				? "audio/wav"
				: target.endsWith(".png")
					? "image/png"
					: "video/mp4",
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
	useSessionViewStore.getState().forget("audio-session");
	host.remove();
	vi.clearAllMocks();
	vi.unstubAllGlobals();
});
it("音频卡片折叠时只显示文件名和时长，展开才挂载会话播放器", async () => {
	const readAudio = { name: "test.mp3", duration: 190.51, mimeType: "audio/mpeg", digest: "e".repeat(64) };
	const tool: UIToolCall = {
		key: "call",
		id: "call",
		name: "read",
		args: JSON.stringify({ path: "dir/test.mp3", limit: 2 }),
		output: "Full audio file ...",
		state: "done",
		readAudio,
	};
	useSessionViewStore.getState().ensure("audio-session");
	const render = (tools: UIToolCall[]) =>
		act(() =>
			root.render(
				<SessionViewContext.Provider value="audio-session">
					<MetaGroup items={[{ thinking: "", tools }]} working={false} />
				</SessionViewContext.Provider>,
			),
		);
	await render([tool]);
	expect(host.textContent).toContain("test.mp3 · 3:10");
	expect(host.textContent).not.toContain("dir/");
	expect(api.prepareMedia).not.toHaveBeenCalled();
	await act(async () => host.querySelector("summary")?.click());
	const label = Array.from(host.querySelectorAll("summary span")).find(
		(el) => el.childElementCount === 0 && el.textContent === "test.mp3 · 3:10",
	);
	expect(label).toBeTruthy();
	await act(async () => {
		label?.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
	});
	expect(document.querySelector('[role="tooltip"]')?.textContent).toBe("dir/test.mp3\naudio/mpeg · 190.51 s");
	await act(async () => {
		label?.dispatchEvent(new PointerEvent("pointerout", { bubbles: true }));
	});
	expect(document.querySelector('[role="tooltip"]')).toBeNull();
	expect(host.querySelector("pre")).toBeNull();
	expect(host.textContent?.match(/test\.mp3/g)).toHaveLength(1);
	expect(host.querySelector(".media-compact input[type=range]")).not.toBeNull();
	expect(host.querySelectorAll(".media-compact button")).toHaveLength(3);
	expect(api.prepareMedia).toHaveBeenCalledWith(
		expect.objectContaining({ sessionId: "audio-session", asset: readAudio.digest, target: "test.mp3" }),
	);
	expect(host.querySelector("audio")?.autoplay).toBe(false);
	const failed: UIToolCall = { ...tool, key: "retry", id: "retry", state: "error", readAudio: undefined };
	await render([failed, tool]);
	expect(host.querySelector("summary")?.textContent).toContain("test.mp3 · 3:10");
	await act(async () => host.querySelector("summary")?.click());
	expect(host.querySelectorAll("details")).toHaveLength(3);
});

async function show(text: string, streaming = false, isolated = false) {
	await act(async () =>
		root.render(
			<Markdown text={text} sessionId="test" cwd="/project" streaming={streaming} isolated={isolated} />,
		),
	);
}
it.each([
	["- [photo.jpg](", true],
	["![封面](./封面.png", true],
	["[封面](./封面.png", true],
	["![成片](./成片.mp4", true],
	["[片段](./成片.mp4#t=2", true],
	["[clip](file:///project/clip.mp4", true],
	["[docs](", false],
] as const)(
	"renders an unfinished leading link %s (streaming=%s) without activating it",
	async (link, streaming) => {
		await show(`Files\n\n${link}`, streaming);
		expect(host.textContent).toContain("Files");
		expect(host.querySelector(".media-sources, .media-card, video")).toBeNull();
		expect(api.prepareMedia).not.toHaveBeenCalled();
		expect(api.webPreview).not.toHaveBeenCalled();
	},
);

it("recognizes standalone project media with either Markdown link syntax", async () => {
	await show("[横版](./wide.png)\n\n![竖版](./tall.png)\n![成片](./a.mp4)\n![配乐](./b.wav)");
	expect(host.querySelectorAll(".media-gallery img")).toHaveLength(2);
	expect(host.querySelectorAll("video")).toHaveLength(1);
	expect(host.querySelectorAll("audio")).toHaveLength(1);
	expect(api.prepareMedia).toHaveBeenCalledTimes(4);
});

it("正文音频和读取详情使用同一行播放器，正文保留文件名，视频样式独立", async () => {
	await show("[Listen](./music.mp3)\n\n[Watch](./movie.mp4)");
	const player = host.querySelector(".media-block .media-audio.media-compact");
	expect(player?.querySelector("audio")?.autoplay).toBe(false);
	expect(player?.querySelector(".media-wave input[type=range]")).not.toBeNull();
	expect(player?.querySelectorAll("button")).toHaveLength(3);
	expect(player?.closest(".media-block")?.textContent?.match(/music\.mp3/g)).toHaveLength(1);
	expect(host.querySelector("video")?.closest(".media-compact")).toBeNull();
});

it("does not promote image links in prose, code, web links or isolated messages", async () => {
	await show("参考 [附件](./a.png)。\n\n`[示例](./b.png)`\n\n[网页](https://example.org/c.png)");
	expect(host.querySelector('a[href="./a.png"]')).toBeTruthy();
	await show("[附件](./a.png)\n\n![成片](./a.mp4)", false, true);
	expect(api.prepareMedia).not.toHaveBeenCalled();
});

it("opens a timestamp without a matching player on demand at the requested position", async () => {
	await show("[片段](./a.mp4#t=2.5)");
	expect(api.prepareMedia).not.toHaveBeenCalled();
	await act(async () => host.querySelector<HTMLButtonElement>(".media-inline-play")?.click());
	expect(api.prepareMedia).toHaveBeenCalledWith(expect.objectContaining({ target: "./a.mp4" }));
	const video = document.querySelector("dialog video");
	if (!(video instanceof HTMLVideoElement)) throw Error("Missing clip");
	Object.defineProperty(video, "duration", { value: 10 });
	await act(() => {
		video.dispatchEvent(new Event("loadedmetadata"));
	});
	expect(video.currentTime).toBe(2.5);
});

it("opens the selected occurrence when the same image appears twice", async () => {
	await show("![a](./a.png) ![b](./a.png)");
	await act(() => host.querySelectorAll<HTMLButtonElement>(".media-gallery .media-picture")[1]?.click());
	expect(document.querySelector("[data-image-preview]")?.textContent).toContain("2 / 2");
});

it("renders every stream prefix without preparing an incomplete media destination", async () => {
	const answer = "[图](./a.png)\n![片](./b.mp4)\n[音](./c.wav)\n\n来源：[文档](https://example.org)";
	for (let i = 1; i <= answer.length; i++) {
		const text = answer.slice(0, i);
		api.prepareMedia.mockClear();
		// Mount at each cut so smooth streaming cannot skip a partial destination.
		await act(async () =>
			root.render(<Markdown key={i} text={text} sessionId="test" cwd="/project" streaming />),
		);
		for (const [request] of api.prepareMedia.mock.calls) expect(text).toContain(`(${request.target})`);
	}
	expect(host.querySelectorAll("video,audio,.media-picture img")).toHaveLength(3);
	expect(api.webPreview).not.toHaveBeenCalled();
});

it("activates the video only after its leading link closes", async () => {
	await show("[Watch](./clip.mp4");
	expect(api.prepareMedia).not.toHaveBeenCalled();
	await show("[Watch](./clip.mp4)");
	expect(host.querySelector("video")).toBeTruthy();
	expect(api.prepareMedia).toHaveBeenCalledOnce();
});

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
	expect(host.querySelectorAll(".media-card button")).toHaveLength(1);
	expect(document.querySelectorAll("[role=dialog] button")).toHaveLength(2);
	await act(() => {
		host.querySelector<HTMLElement>(".media-source")?.focus();
	});
	expect(document.querySelectorAll("[role=dialog] button")).toHaveLength(2);
	expect(api.webPreview).not.toHaveBeenCalled();
});
it("recognizes bare web URLs but only embeds standalone file links", async () => {
	await show("https://example.org/");
	expect(host.querySelector(".media-card a")?.getAttribute("href")).toBe("https://example.org/");
	await show(
		"https://example.org/demo.mp4\n\n./movie.mp4\n\n试听 [music](./music.mp3)。\n\n[视频](./movie.mp4)\n\n[音频](./music.mp3)",
	);
	expect(host.querySelector(".media-card a")?.getAttribute("href")).toBe("https://example.org/demo.mp4");
	expect(host.querySelectorAll("video")).toHaveLength(1);
	expect(host.querySelectorAll("audio")).toHaveLength(1);
	expect(api.prepareMedia).toHaveBeenCalledTimes(2);
});
it("associates identical absolute and relative file links without hiding a later standalone frame", async () => {
	const frame = "![frame](./frame.png) [00:02](/project/one.mp4#t=2)";
	await show(`[Watch](./one.mp4)\n\n${frame}\n\nNotes\n\n${frame}`);
	expect(host.querySelectorAll(".media-stills img")).toHaveLength(1);
	expect(host.querySelectorAll(".media-picture img")).toHaveLength(2);
	await show("[Watch](./one.mp4)\n\n[Duplicate](/project/one.mp4)\n\nSee [00:02](./one.mp4#t=2)");
	expect(host.querySelector("button[data-time]")).toBeNull();
});

it("labels the video icons and updates them when muted or exiting fullscreen", async () => {
	await show("[Watch](./clip.mp4)");
	const film = host.querySelector(".media-film");
	if (!film) throw Error("Missing video");
	const buttons = film.querySelectorAll("button");
	const [reveal, save, play, sound, full] = [...buttons].filter((button) => button.querySelector("svg"));
	for (const button of [reveal, save, play, sound, full]) {
		expect(button?.title).toBeTruthy();
		expect(button?.getAttribute("aria-label")).toEqual(button?.title);
	}
	if (!sound || !full) throw Error("Missing video controls");
	const before = [sound.title, full.title];
	await act(() => sound.click());
	expect(sound.title).not.toEqual(before[0]);
	expect(film.querySelector("video")?.muted).toBe(true);
	Object.defineProperty(document, "fullscreenElement", { configurable: true, value: film });
	try {
		await act(() => {
			document.dispatchEvent(new Event("fullscreenchange"));
		});
		expect(full.title).not.toEqual(before[1]);
		Object.defineProperty(document, "fullscreenElement", { configurable: true, value: null });
		await act(() => {
			document.dispatchEvent(new Event("fullscreenchange"));
		});
		expect(full.title).toEqual(before[1]);
	} finally {
		Reflect.deleteProperty(document, "fullscreenElement");
	}
});
it("keeps playback controls mounted when saving fails", async () => {
	await show("[Music](./music.wav)");
	const audio = host.querySelector("audio");
	api.mediaAction.mockRejectedValueOnce(new Error("Disk full"));
	await act(async () => {
		host.querySelector<HTMLButtonElement>(".media-audio button:last-child")?.click();
	});
	expect(audio).toBeTruthy();
	expect(host.querySelector("audio")).toBe(audio);
});
it("does not apply a previous clip's timecodes to a manual replacement", async () => {
	await show("[Watch](./old.mp4)\n\n[00:02](./old.mp4#t=2)");
	await act(() => {
		host.querySelector("video")?.dispatchEvent(new Event("error"));
	});
	await act(async () => {
		host.querySelectorAll("button")[1]?.click();
	});
	const replacement = host.querySelector("video");
	if (!replacement) throw Error("Missing replacement");
	Object.defineProperty(replacement, "duration", { value: 10 });
	const play = vi.spyOn(replacement, "play").mockResolvedValue();
	await act(() => {
		host.querySelector<HTMLButtonElement>("button[data-time]")?.click();
	});
	expect(play).not.toHaveBeenCalled();
});
it("keeps an inline video mounted while the final keyframes are grouped", async () => {
	const text = "[Watch](./one.mp4)\n\n![frame](./frame.png) [00:02](./one.mp4#t=2)";
	await show(text, true);
	const film = host.querySelector("video");
	expect(film).toBeTruthy();
	await show(text);
	expect(host.querySelector("video")).toBe(film);
	expect(host.querySelectorAll(".media-stills img")).toHaveLength(1);
});

it.each(["\n", "  \n", "\n\n"])("embeds media on its own line after a label (%j)", async (separator) => {
	const path = "/project/Percho-做你所想如你所愿.mp4";
	await show(`**视频**（约 104 MB）${separator}[视频](<${path}>)\n[配乐](./music.mp3)\n以上是全部内容。`);
	expect(host.querySelector("video")).toBeTruthy();
	expect(host.querySelector("audio")).toBeTruthy();
	expect(host.textContent).toContain("104 MB");
	expect(host.textContent).toContain("以上是全部内容");
	expect(api.prepareMedia).toHaveBeenCalledTimes(2);
});
it("embeds media in list items and activates inline references only on demand", async () => {
	await show("- [Watch](./a.mp4)\n- [Listen](./b.mp3)\n\n回看 [片段](./c.mp4)。");
	expect(host.querySelectorAll("video")).toHaveLength(1);
	expect(host.querySelectorAll("audio")).toHaveLength(1);
	expect(api.prepareMedia).toHaveBeenCalledTimes(2);
	await act(async () => host.querySelector<HTMLButtonElement>(".media-inline-play")?.click());
	expect(document.querySelector("dialog video")).toBeTruthy();
	expect(api.prepareMedia).toHaveBeenCalledTimes(3);
});
it("keeps explicit keyframes on adjacent lines with their player", async () => {
	await show("成片\n[视频](./a.mp4)\n![封面](./frame.png) [00:02](./a.mp4#t=2)");
	expect(host.querySelectorAll(".media-stage video")).toHaveLength(1);
	expect(host.querySelectorAll(".media-stills img")).toHaveLength(1);
	expect(host.querySelectorAll(".media-stills [data-time]")).toHaveLength(1);
});

it("groups adjacent standalone pictures without consuming the following movie", async () => {
	await show("![横版](./wide.png)\n\n![竖版](./tall.png)\n\n[成片](./a.mp4)");
	expect(host.querySelectorAll(".media-gallery img")).toHaveLength(2);
	expect(host.querySelector("video")).toBeTruthy();
	await act(() => host.querySelector<HTMLButtonElement>(".media-gallery .media-picture")?.click());
	expect(document.querySelector("[data-image-preview]")?.textContent).toContain("1 / 2");
});

it("binds the saved image to the matching path even when Markdown encodes the filename", async () => {
	await act(async () =>
		root.render(
			<SavedPictures.Provider value={[{ path: "./封面.png", asset: "a".repeat(64) }]}>
				<Markdown sessionId="test" cwd="/project" text={"[A](./封面.png)\n\n![B](./other/封面.png)"} />
			</SavedPictures.Provider>,
		),
	);
	expect(api.prepareMedia.mock.calls[0]?.[0]).toMatchObject({ asset: "a".repeat(64) });
	expect(api.prepareMedia.mock.calls[1]?.[0]).not.toHaveProperty("asset");
	expect(host.querySelectorAll("img")).toHaveLength(2);
});

it.each(["success", "error"])(
	"reserves four slots before sampling a visible video and handles decoder %s",
	async (result) => {
		let enter = () => {};
		const original = window.IntersectionObserver;
		class Visible extends original {
			constructor(callback: IntersectionObserverCallback) {
				super(callback);
				this.observe = (target) => {
					if (target.classList.contains("media-stage"))
						enter = () => callback([{ target, isIntersecting: true } as IntersectionObserverEntry], this);
				};
			}
		}
		vi.stubGlobal("IntersectionObserver", Visible);
		let ids = 0;
		const create = vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:test-${++ids}`);
		const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
		const canvas = vi
			.spyOn(HTMLCanvasElement.prototype, "getContext")
			.mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D);
		const encode = vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((cb) => cb(new Blob()));
		const make = vi.spyOn(document, "createElement");
		try {
			const text = `[Movie](./movie-${result}.mp4)`;
			await show(text);
			const film = host.querySelector("video");
			const decoders = () =>
				make.mock.results
					.map((r) => r.value)
					.filter((el): el is HTMLVideoElement => el instanceof HTMLVideoElement && !el.isConnected);
			if (!film) throw Error("missing video");
			expect(decoders()).toHaveLength(0);
			// The container query needs four slots on the first paint, before decoding starts.
			expect(host.querySelectorAll(".media-stills > *")).toHaveLength(4);
			expect(host.querySelector(".media-stills button")).toBeNull();
			await act(() => enter());
			const decoder = decoders()[0];
			if (!decoder) throw Error("missing decoder");
			Object.defineProperties(decoder, {
				duration: { value: 60 },
				videoWidth: { value: 1920 },
				videoHeight: { value: 1080 },
			});
			const sample = decoder;
			if (result === "error") {
				await act(async () => {
					sample.dispatchEvent(new Event("error"));
				});
				expect(host.querySelector(".media-stills")).toBeNull();
				expect(host.querySelector("video")).toBe(film);
				return;
			}
			await act(async () => {
				sample.dispatchEvent(new Event("loadedmetadata"));
				expect(sample.currentTime).toBeCloseTo(39.6);
				sample.dispatchEvent(new Event("seeked"));
			});
			expect(film.getAttribute("poster")).toBe("blob:test-1");
			expect(host.querySelectorAll(".media-still-placeholder")).toHaveLength(4);
			await show("away");
			expect(api.mediaAction).not.toHaveBeenCalled();
			api.prepareMedia.mockResolvedValueOnce({
				url: "percho-media://resource/next",
				version: "./movie-success.mp4",
				mime: "video/mp4",
				size: 10,
			});
			await show(text);
			expect(host.querySelector("video")?.getAttribute("poster")).toBe("blob:test-1");
			await act(async () => {
				for (let i = 0; i < 3; i++) sample.dispatchEvent(new Event("seeked"));
			});
			expect(host.querySelectorAll(".media-stills img")).toHaveLength(4);
			expect(film.currentTime).toBe(0);
			expect(api.mediaAction).toHaveBeenCalledWith({ url: "percho-media://resource/abc", action: "release" });
			const thumbnails = () =>
				Array.from(host.querySelectorAll<HTMLImageElement>(".media-stills img"), (i) => i.src);
			expect(thumbnails()).toEqual(["blob:test-2", "blob:test-3", "blob:test-1", "blob:test-4"]);
			await show("done");
			await show(text);
			expect(thumbnails()).toHaveLength(4);
			expect(host.querySelector("video")?.getAttribute("poster")).toBe("blob:test-1");
			expect(encode).toHaveBeenCalledTimes(4);
			expect(revoke).not.toHaveBeenCalled();
			await show("away");
			api.prepareMedia.mockResolvedValueOnce({
				url: "percho-media://resource/new-version",
				version: "changed",
				mime: "video/mp4",
				size: 10,
			});
			await show(text);
			expect(thumbnails()).toHaveLength(0);
			expect(host.querySelector("video")?.getAttribute("poster")).toBeFalsy();
		} finally {
			for (const spy of [create, revoke, canvas, encode, make]) spy.mockRestore();
		}
	},
);

it("waits for the conversation viewport before preparing a saved image", async () => {
	await act(async () =>
		root.render(
			<HistoryImageRootProvider root={null}>
				<Markdown text="![cover](./cover.png)" sessionId="one" cwd="/project" />
			</HistoryImageRootProvider>,
		),
	);
	expect(api.prepareMedia).not.toHaveBeenCalled();
	await act(async () => host.querySelector<HTMLButtonElement>(".media-picture")?.click());
	expect(api.prepareMedia).toHaveBeenCalledOnce();
});
it("reserves the small SSH video grid before playback and again on retry", async () => {
	const sessionId = environmentEntityKey(
		{ kind: "ssh", connectionId: "ssh", environmentId: "remote" },
		"one",
	);
	await act(async () =>
		root.render(<Markdown text="[clip](./small.mp4)" sessionId={sessionId} cwd="/project" />),
	);
	const slots = () => host.querySelectorAll(".media-stills[data-deferred] > *");
	expect(slots()).toHaveLength(4);
	const v = host.querySelector("video");
	if (!v) throw Error("Missing SSH video");
	Object.defineProperty(v, "duration", { value: 10 });
	await act(() => {
		v.dispatchEvent(new Event("durationchange"));
	});
	expect(slots()).toHaveLength(0);
	await act(() => {
		v.dispatchEvent(new Event("error"));
	});
	await act(async () => host.querySelector<HTMLButtonElement>(".media-file [role=status] + button")?.click());
	expect(slots()).toHaveLength(4);
	expect(host.querySelector("video")?.preload).toBe("none");
});

it("drops a buffered SSH video immediately on disconnect and retries without preloading", async () => {
	const environment = { kind: "ssh", connectionId: "ssh", environmentId: "remote" } as const;
	const sessionId = environmentEntityKey(environment, "one");
	await act(async () =>
		root.render(<Markdown text="[clip](./disconnect.mp4)" sessionId={sessionId} cwd="/project" />),
	);
	expect(host.querySelector("video")).toBeTruthy();
	await act(() => invalidateImageEnvironment(environment));
	expect(host.querySelector("video")).toBeNull();
	expect(host.querySelector(".media-file [role=status]")).toBeTruthy();
	expect(api.mediaAction).toHaveBeenCalledTimes(1);
	await act(async () => host.querySelector<HTMLButtonElement>(".media-file [role=status] + button")?.click());
	expect(host.querySelector("video")?.preload).toBe("none");
	expect(api.prepareMedia).toHaveBeenCalledTimes(2);
});

it("uses the decoded display ratio for the player and stills, scoped to the SSH file version", async () => {
	const environment = { kind: "ssh", connectionId: "portrait", environmentId: "remote" } as const;
	const sessionId = environmentEntityKey(environment, "one");
	async function mount(version: string) {
		api.prepareMedia.mockResolvedValueOnce({
			url: `percho-media://resource/${version}`,
			version,
			mime: "video/mp4",
			size: 9 * 1024 * 1024,
		});
		await act(async () =>
			root.render(<Markdown text="[clip](./portrait.mp4)" sessionId={sessionId} cwd="/project" />),
		);
		const video = host.querySelector("video");
		if (!video) throw Error("Missing video");
		return video;
	}
	const ratio = () =>
		host.querySelector<HTMLElement>(".media-stage")?.style.getPropertyValue("--media-ratio");
	const film = await mount("first");
	expect(film.preload).toBe("none");
	await act(() => {
		film.dispatchEvent(new Event("loadedmetadata"));
	});
	expect(ratio()).toBe("");
	Object.defineProperties(film, { videoWidth: { value: 720 }, videoHeight: { value: 1280 } });
	await act(() => {
		film.dispatchEvent(new Event("loadedmetadata"));
	});
	expect(Number(ratio())).toBe(9 / 16);
	await show("away");
	expect((await mount("first")).preload).toBe("none");
	expect(Number(ratio())).toBe(9 / 16);
	await show("away");
	await mount("changed");
	expect(ratio()).toBe("");
	await show("away");
	invalidateImageEnvironment(environment);
	await mount("first");
	expect(ratio()).toBe("");
});

it("renders Windows drive-letter Markdown images in local win32 sessions", async () => {
	const previous = api.platform;
	api.platform = "win32";
	try {
		for (const target of ["C:/outside/preview.png", String.raw`C:\outside\preview.png`]) {
			api.prepareMedia.mockClear();
			await act(async () =>
				root.render(
					<Markdown text={`![场景预览](${target})`} sessionId="win-session" cwd={String.raw`D:\project`} />,
				),
			);
			expect(api.prepareMedia).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "win-session" }));
			const [request] = api.prepareMedia.mock.lastCall ?? [];
			expect(decodeURIComponent(request?.target ?? "")).toBe(target);
			expect(host.querySelector(".media-picture, .media-picture img")).toBeTruthy();
			expect(host.querySelector('img[src^="C:"]')).toBeNull();
		}
	} finally {
		api.platform = previous;
	}
});

it.each([
	{ platform: "darwin", directory: "/project" },
	{
		platform: "win32",
		directory: environmentEntityKey(
			{ kind: "ssh", connectionId: "test", environmentId: "remote" },
			"/srv/project",
		),
	},
])("does not read Windows drive-letter images for %o", async ({ platform, directory }) => {
	const previous = api.platform;
	api.platform = platform;
	try {
		await act(async () =>
			root.render(
				<Markdown
					text={String.raw`![场景预览](C:\outside\preview.png)`}
					sessionId="other-session"
					cwd={directory}
				/>,
			),
		);
		expect(api.prepareMedia).not.toHaveBeenCalled();
		expect(host.querySelector(".media-picture")).toBeNull();
	} finally {
		api.platform = previous;
	}
});

it("uses the saved snapshot asset for a Windows drive-letter image", async () => {
	const previous = api.platform;
	api.platform = "win32";
	try {
		await act(async () =>
			root.render(
				<SavedPictures.Provider value={[{ path: String.raw`C:\outside\preview.png`, asset: "a".repeat(64) }]}>
					<Markdown
						text="![场景预览](C:%5Coutside%5Cpreview.png)"
						sessionId="win-session"
						cwd={String.raw`D:\project`}
					/>
				</SavedPictures.Provider>,
			),
		);
		expect(api.prepareMedia).toHaveBeenCalledWith(
			expect.objectContaining({ target: "C:%5Coutside%5Cpreview.png", asset: "a".repeat(64) }),
		);
	} finally {
		api.platform = previous;
	}
});

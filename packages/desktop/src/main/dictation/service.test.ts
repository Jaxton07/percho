import { EventEmitter } from "node:events";
import type { DictationRequest } from "@percho/shared";
import type { IpcMainInvokeEvent, WebContents } from "electron";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { canCaptureAudio, dictate } from "./service";

const mocks = vi.hoisted(() => ({
	verified: vi.fn(),
	available: vi.fn(),
	installPack: vi.fn(),
	fetch: vi.fn(),
	fork: vi.fn(),
	mainFrame: vi.fn(),
}));
vi.mock("../audio/worker", () => ({ spawnAudio: mocks.fork }));
vi.mock("electron", () => ({
	app: { getAppPath: () => "/app" },
	net: { fetch: mocks.fetch },
}));
vi.mock("../audio/pack", () => ({
	verified: mocks.verified,
	installLatest: mocks.installPack,
	availablePack: mocks.available,
	installedPaths: async (_: string, kind: string) => ({ kind }),
	packInfo: () => ({ version: "v0.1.0" }),
}));
vi.mock("../workbench-window", () => ({ isWorkbenchMainFrame: mocks.mainFrame }));

const contents = new EventEmitter() as WebContents;
const call = (action: DictationRequest["action"], id = "first", samples = new Float32Array([0])) =>
	dictate({ action, id, samples }, { sender: contents } as IpcMainInvokeEvent);
const child = Object.assign(new EventEmitter(), { postMessage: vi.fn(), kill: vi.fn() });

beforeEach(() => {
	vi.useFakeTimers();
	vi.resetAllMocks();
	mocks.mainFrame.mockReturnValue(true);
	mocks.verified.mockResolvedValue(true);
	mocks.fork.mockReturnValue(child);
	child.postMessage.mockImplementation((data) =>
		child.emit("message", data === "finish" ? "final" : "partial"),
	);
});
afterEach(() => {
	contents.emit("destroyed");
	vi.runOnlyPendingTimers();
	child.removeAllListeners();
	vi.useRealTimers();
});

it("rejects subframes and invalid operation ids before touching files or audio", async () => {
	mocks.mainFrame.mockReturnValueOnce(false);
	await expect(call("start")).rejects.toThrow();
	await expect(call("start", "")).rejects.toThrow();
	expect(mocks.verified).not.toHaveBeenCalled();
	expect(canCaptureAudio(contents)).toBe(false);
});

it("requires a separate explicit download and does not open a microphone after installation", async () => {
	mocks.verified.mockResolvedValue(false);
	expect(await call("start")).toEqual({ state: "missing" });
	expect(mocks.fetch).not.toHaveBeenCalled();
	mocks.fetch.mockResolvedValue({ ok: true, body: [] });
	expect(await call("install")).toEqual({ state: "installed", pack: { version: "v0.1.0" } });
	expect(mocks.installPack).toHaveBeenCalledOnce();
	expect(mocks.fork).not.toHaveBeenCalled();
	expect(canCaptureAudio(contents)).toBe(false);
});

it("serializes audio behind the load acknowledgement and unloads a warm worker", async () => {
	child.postMessage.mockImplementationOnce(() => undefined);
	expect(await call("start")).toEqual({ state: "ready" });
	expect(canCaptureAudio(contents)).toBe(true);
	expect(canCaptureAudio(new EventEmitter() as WebContents)).toBe(false);
	expect(await call("cancel", "stale")).toEqual({ state: "cancelled" });
	const reply = call("audio");
	await Promise.resolve();
	expect(child.postMessage).toHaveBeenCalledTimes(1);
	child.emit("message", "");
	expect(await reply).toEqual({ state: "text", text: "partial" });
	expect(await call("finish")).toEqual({ state: "text", text: "final" });
	expect(canCaptureAudio(contents)).toBe(false);
	vi.advanceTimersByTime(29_000);
	expect(child.kill).not.toHaveBeenCalled();
	await call("start", "second");
	await call("finish", "second");
	expect(mocks.fork).toHaveBeenCalledOnce();
	vi.advanceTimersByTime(30_000);
	expect(child.kill).toHaveBeenCalledOnce();
});

it.each([new Float32Array(), new Float32Array([NaN]), new Float32Array(4097)])(
	"drops invalid audio before forwarding",
	async (samples) => {
		await call("start");
		await expect(call("audio", "first", samples)).rejects.toThrow();
		expect(child.postMessage).toHaveBeenCalledTimes(1);
		expect(child.kill).toHaveBeenCalledOnce();
		expect(canCaptureAudio(contents)).toBe(false);
	},
);

it("cancels a slow startup on navigation and rejects late replies", async () => {
	child.postMessage.mockImplementationOnce(() => undefined);
	await call("start");
	const audio = call("audio");
	contents.emit("did-start-loading");
	expect(await audio).toEqual({ state: "cancelled" });
	expect(canCaptureAudio(contents)).toBe(false);
	expect(await call("finish")).toEqual({ state: "cancelled" });
	expect(child.kill).toHaveBeenCalledOnce();
});

it("stops when the utility process exits unexpectedly", async () => {
	await call("start");
	child.postMessage.mockImplementationOnce(() => child.emit("exit"));
	await expect(call("audio")).rejects.toThrow();
	expect(canCaptureAudio(contents)).toBe(false);
});

it("retires the process after ten consecutive dictations even with no idle time", async () => {
	for (let i = 0; i < 10; i++) {
		await call("start", String(i));
		await call("finish", String(i));
	}
	expect(mocks.fork).toHaveBeenCalledOnce();
	expect(child.kill).toHaveBeenCalledOnce();
});

it("aborts the network request without enabling the microphone or publishing a pack", async () => {
	mocks.verified.mockResolvedValue(false);
	mocks.installPack.mockImplementation(
		(_root, _kind, _fetch, signal) =>
			new Promise((_ok, fail) => signal.addEventListener("abort", () => fail(new Error("aborted")))),
	);
	const pending = call("install");
	await Promise.resolve();
	await Promise.resolve();
	await call("cancel");
	expect(await pending).toEqual({ state: "cancelled" });
	expect(mocks.installPack).toHaveBeenCalledOnce();
	expect(canCaptureAudio(contents)).toBe(false);
});

it("keeps local status offline and retires a warm decoder on explicit update", async () => {
	await call("start");
	await call("finish");
	expect(await call("status")).toMatchObject({ state: "installed", pack: { version: "v0.1.0" } });
	expect(mocks.available).not.toHaveBeenCalled();
	mocks.available.mockResolvedValue({ version: "v0.2.0" });
	expect(await call("checkUpdate")).toEqual({ state: "release", pack: { version: "v0.2.0" } });
	expect(mocks.installPack).not.toHaveBeenCalled();
	expect(child.kill).not.toHaveBeenCalled();
	await call("install", "update");
	expect(mocks.installPack).toHaveBeenCalledOnce();
	expect(child.kill).toHaveBeenCalledOnce();
	expect(canCaptureAudio(contents)).toBe(false);
});

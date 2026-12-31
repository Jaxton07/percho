import { EventEmitter } from "node:events";
import type { IpcMainInvokeEvent, WebContents } from "electron";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readSpeech } from "./service";

const mocks = vi.hoisted(() => ({
	verified: vi.fn(),
	available: vi.fn(),
	install: vi.fn(),
	mainFrame: vi.fn(),
	idle: vi.fn(),
	fork: vi.fn(),
	fetch: vi.fn(),
}));
vi.mock("../audio/worker", () => ({ spawnAudio: mocks.fork }));
vi.mock("electron", () => ({
	app: { getAppPath: () => "/app" },
	net: { fetch: mocks.fetch },
}));
vi.mock("../workbench-window", () => ({ isWorkbenchMainFrame: mocks.mainFrame }));
vi.mock("../audio/pack", () => ({
	verified: mocks.verified,
	installLatest: mocks.install,
	availablePack: mocks.available,
	installedPaths: async (_: string, kind: string) => ({ kind }),
	packInfo: () => ({ version: "v0.1.0" }),
}));
vi.mock("../dictation/service", () => ({ releaseIdleDictation: mocks.idle }));
const owner = new EventEmitter() as WebContents;
const event = { sender: owner } as IpcMainInvokeEvent;
const first = {
	id: "test",
	action: "synthesize",
	text: "早上好！",
	speed: 0.95,
	lang: "zh",
	last: false,
} as const;
const audio = { samples: new Float32Array([0.04]), sampleRate: 16000 };
const child = Object.assign(new EventEmitter(), { postMessage: vi.fn(), kill: vi.fn() });
beforeEach(() => {
	vi.resetAllMocks();
	vi.useFakeTimers();
	mocks.mainFrame.mockReturnValue(true);
	mocks.verified.mockResolvedValue(true);
	mocks.fork.mockReturnValue(child);
	child.postMessage.mockImplementation(() => child.emit("message", audio));
});
afterEach(() => {
	owner.emit("destroyed");
	child.removeAllListeners();
	vi.useRealTimers();
});

it("checks the caller and validates the synthesis request before starting native work", async () => {
	mocks.mainFrame.mockReturnValueOnce(false);
	await expect(readSpeech(first, event)).rejects.toThrow();
	for (const invalid of [
		{ id: "" },
		{ lang: "invalid" as "zh" },
		{ speed: NaN },
		{ text: "a".repeat(121) },
	]) {
		await expect(readSpeech({ ...first, ...invalid }, event)).rejects.toThrow();
	}
	expect(mocks.verified).not.toHaveBeenCalled();
	expect(mocks.fork).not.toHaveBeenCalled();
});

it("never downloads implicitly and keeps the reading and dictation packs separate", async () => {
	mocks.verified.mockResolvedValue(false);
	expect(await readSpeech(first, event)).toEqual({ state: "missing" });
	expect(mocks.fetch).not.toHaveBeenCalled();
	mocks.fetch.mockResolvedValue({ ok: true, body: [] });
	expect(await readSpeech({ action: "install", id: first.id }, event)).toEqual({
		state: "ready",
		pack: { version: "v0.1.0" },
	});
	expect(mocks.install.mock.calls[0]?.[1]).toBe("tts");
	expect(mocks.fork).not.toHaveBeenCalled();
});

it("reuses one worker across languages, releasing it with the final audio", async () => {
	expect(await readSpeech(first, event)).toEqual({ state: "audio", ...audio });
	expect(child.kill).not.toHaveBeenCalled();
	expect(mocks.idle).toHaveBeenCalledOnce();
	await readSpeech({ ...first, lang: "en", text: "Good morning!", last: true }, event);
	expect(mocks.fork).toHaveBeenCalledOnce();
	expect(mocks.verified).toHaveBeenCalledOnce();
	expect(child.kill).toHaveBeenCalledOnce();
	expect(owner.listenerCount("destroyed")).toBe(0);
});

it("cancels native work on navigation and rejects concurrent synthesis", async () => {
	child.postMessage.mockImplementationOnce(() => {});
	const pending = readSpeech(first, event);
	await Promise.resolve();
	await expect(readSpeech(first, event)).rejects.toThrow("busy");
	await readSpeech({ action: "cancel", id: "other" }, event);
	expect(child.kill).not.toHaveBeenCalled();
	owner.emit("did-start-loading");
	expect(await pending).toEqual({ state: "cancelled" });
	expect(child.kill).toHaveBeenCalledOnce();
});

it("prevents a cancelled startup from spawning a worker and bounds idle time", async () => {
	const pending = readSpeech(first, event);
	await readSpeech({ action: "cancel", id: first.id }, event);
	expect(await pending).toEqual({ state: "cancelled" });
	expect(mocks.fork).not.toHaveBeenCalled();
	await readSpeech(first, event);
	vi.advanceTimersByTime(30_000);
	expect(child.kill).toHaveBeenCalledOnce();
});

it("checks releases only on request and updates even if the current reader is valid", async () => {
	expect(await readSpeech({ action: "status" }, event)).toEqual({
		state: "ready",
		pack: { version: "v0.1.0" },
	});
	expect(mocks.available).not.toHaveBeenCalled();
	mocks.available.mockResolvedValue({ version: "v0.2.0" });
	expect(await readSpeech({ action: "checkUpdate" }, event)).toEqual({
		state: "release",
		pack: { version: "v0.2.0" },
	});
	expect(mocks.install).not.toHaveBeenCalled();
	await readSpeech({ action: "install", id: "update" }, event);
	expect(mocks.install).toHaveBeenCalledOnce();
	expect(mocks.fork).not.toHaveBeenCalled();
});

it("accepts native Linxi audio and rejects unknown rates", async () => {
	const native = { ...audio, sampleRate: 24000 };
	child.postMessage.mockImplementationOnce(() => child.emit("message", native));
	await expect(readSpeech(first, event)).resolves.toEqual({ state: "audio", ...native });
	child.postMessage.mockImplementationOnce(() => child.emit("message", { ...audio, sampleRate: 44100 }));
	await expect(readSpeech({ ...first, last: true }, event)).rejects.toThrow("Invalid speech audio");
});

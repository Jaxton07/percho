import { join } from "node:path";
import type { DictationReply, DictationRequest } from "@percho/shared";
import { app, type IpcMainInvokeEvent, net, type WebContents } from "electron";
import {
	type AudioPaths,
	availablePack,
	installedPaths,
	installLatest,
	packInfo,
	verified,
} from "../audio/pack";
import { spawnAudio } from "../audio/worker";
import { isWorkbenchMainFrame } from "../workbench-window";

const idleMs = 30_000;

class SpeechProcess {
	// Each new utterance owns native buffers that V8 cannot see. Bound warm reuse.
	private remaining = 10;
	private child: ReturnType<typeof spawnAudio>;
	private waiting?: { resolve: (text: string) => void; reject: (error: Error) => void };
	private timeout?: ReturnType<typeof setTimeout>;
	constructor(paths: AudioPaths) {
		this.child = spawnAudio(paths, "asr");
		this.child.on("message", (text) => {
			clearTimeout(this.timeout);
			this.waiting?.resolve(text);
			this.waiting = undefined;
		});
		this.child.once("exit", () => this.dispose(false));
	}
	get reusable() {
		return this.remaining > 0;
	}
	send(data: "start" | "finish" | Float32Array): Promise<string> {
		if (data === "start") this.remaining--;
		if (this.waiting) throw new Error("Outstanding decoder request");
		return new Promise((resolve, reject) => {
			this.waiting = { resolve, reject };
			this.timeout = setTimeout(() => this.dispose(), 30_000);
			this.child.postMessage(data);
		});
	}
	dispose(kill = true) {
		clearTimeout(this.timeout);
		this.waiting?.reject(new Error("Dictation stopped"));
		this.waiting = undefined;
		if (worker === this) worker = undefined;
		if (kill) this.child.kill();
	}
}

interface Operation {
	id: string;
	owner: WebContents;
	controller: AbortController;
	percent: number;
	installing: boolean;
	listening: boolean;
	loaded?: Promise<string>;
	end: () => void;
}
let current: Operation | undefined;
let worker: SpeechProcess | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;

export function releaseIdleDictation() {
	if (current) return;
	clearTimeout(timer);
	worker?.dispose();
}

export function canCaptureAudio(contents: WebContents | null): boolean {
	return !!current?.listening && contents === current.owner;
}

function release(op: Operation, keepWarm = false) {
	if (current !== op) return;
	current = undefined;
	op.owner.off("destroyed", op.end);
	op.owner.off("did-start-loading", op.end);
	op.owner.off("render-process-gone", op.end);
	op.controller.abort();
	clearTimeout(timer);
	if (keepWarm) timer = setTimeout(() => worker?.dispose(), idleMs);
	else worker?.dispose();
}

function begin(id: string, owner: WebContents) {
	if (current) throw new Error("Dictation busy");
	clearTimeout(timer);
	const op: Operation = {
		id,
		owner,
		controller: new AbortController(),
		percent: 0,
		installing: false,
		listening: false,
		end: () => release(op),
	};
	current = op;
	owner.once("destroyed", op.end);
	owner.once("did-start-loading", op.end);
	owner.once("render-process-gone", op.end);
	timer = setTimeout(op.end, 300_000);
	return op;
}

async function prepare(op: Operation, install: boolean): Promise<DictationReply> {
	const root = app.isPackaged ? app.getPath("userData") : join(app.getAppPath(), ".local");
	op.installing = install;
	const { signal } = op.controller;
	try {
		if (install) {
			worker?.dispose();
			const paths = await installLatest(
				root,
				"asr",
				(url, init) => net.fetch(url, init),
				signal,
				(p) => {
					op.percent = p;
				},
			);
			return { state: "installed", pack: packInfo(paths) };
		}
		const paths = await installedPaths(root, "asr");
		if (!paths || (!worker && !(await verified(paths)))) return { state: "missing" };
		signal.throwIfAborted();
		worker ??= new SpeechProcess(paths);
		// Capture can begin while the worker loads weights. The renderer queues a bounded
		// number of blocks and waits for each acknowledgment, including the first one.
		op.loaded = worker.send("start");
		void op.loaded.catch(op.end);
		op.listening = true;
		return { state: "ready" };
	} catch (error) {
		if (signal.aborted) return { state: "cancelled" };
		throw error;
	} finally {
		if (!op.listening) release(op);
	}
}

/** Workbench only. A fresh id owns one download or utterance, never both. */
export async function dictate(
	request: DictationRequest,
	event?: IpcMainInvokeEvent,
): Promise<DictationReply> {
	if (
		!event ||
		!isWorkbenchMainFrame(event) ||
		!request ||
		typeof request.id !== "string" ||
		!request.id ||
		request.id.length > 64
	)
		throw new Error("Invalid dictation request");
	const { action, id } = request;
	if (action === "status" || action === "checkUpdate") {
		if (current?.installing) return { state: "installing", percent: current.percent };
		const root = app.isPackaged ? app.getPath("userData") : join(app.getAppPath(), ".local");
		if (action === "checkUpdate")
			return {
				state: "release",
				pack: await availablePack(root, "asr", (url, init) => net.fetch(url, init)),
			};
		const paths = await installedPaths(root, "asr");
		return paths && (worker || (await verified(paths)))
			? { state: "installed", pack: packInfo(paths) }
			: { state: "missing" };
	}
	if (action === "start" || action === "install")
		return prepare(begin(id, event.sender), action === "install");
	const op = current;
	if (!op || id !== op.id || event.sender !== op.owner) return { state: "cancelled" };
	if (action === "progress") return { state: "installing", percent: op.percent };
	if (action === "cancel") {
		release(op);
		return { state: "cancelled" };
	}
	try {
		if (!op.listening || !worker) throw new Error("No active dictation");
		await op.loaded;
		op.controller.signal.throwIfAborted();
		if (action === "finish") {
			op.listening = false;
			const text = await worker.send("finish");
			release(op, worker.reusable);
			return { state: "text", text };
		}
		if (
			action !== "audio" ||
			!(request.samples instanceof Float32Array) ||
			!request.samples.length ||
			request.samples.length > 4096 ||
			!request.samples.every(Number.isFinite)
		)
			throw new Error("Invalid microphone samples");
		clearTimeout(timer);
		timer = setTimeout(op.end, idleMs);
		return { state: "text", text: await worker.send(request.samples) };
	} catch (error) {
		if (op.controller.signal.aborted) return { state: "cancelled" };
		release(op);
		throw error;
	}
}

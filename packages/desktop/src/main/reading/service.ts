import { join } from "node:path";
import type { ReadingAudio, ReadingReply, ReadingRequest, SpeechSegment } from "@percho/shared";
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
import { releaseIdleDictation } from "../dictation/service";
import { isWorkbenchMainFrame } from "../workbench-window";

interface Operation {
	id: string;
	owner: WebContents;
	abort: AbortController;
	percent?: number;
	worker?: ReturnType<typeof spawnAudio>;
	busy: boolean;
	timer?: ReturnType<typeof setTimeout>;
	stop: () => void;
}
let current: Operation | undefined;

function begin(id: string, owner: WebContents) {
	const op: Operation = {
		id,
		owner,
		abort: new AbortController(),
		busy: false,
		stop: () => {
			if (current !== op) return;
			current = undefined;
			clearTimeout(op.timer);
			owner.off("destroyed", op.stop);
			owner.off("did-start-loading", op.stop);
			owner.off("render-process-gone", op.stop);
			op.abort.abort();
			op.worker?.kill();
		},
	};
	current = op;
	owner.once("destroyed", op.stop);
	owner.once("did-start-loading", op.stop);
	owner.once("render-process-gone", op.stop);
	return op;
}

function synthesize(op: Operation, paths: AudioPaths, segment: SpeechSegment) {
	if (!op.worker) {
		releaseIdleDictation();
		op.worker = spawnAudio(paths, "tts");
		op.worker.once("exit", op.stop);
	}
	const child = op.worker;
	return new Promise<ReadingAudio>((resolve, reject) => {
		const { signal } = op.abort;
		const cancel = () => reject(new Error("Speech synthesis interrupted"));
		signal.addEventListener("abort", cancel, { once: true });
		child.once("message", (audio: ReadingAudio) => {
			signal.removeEventListener("abort", cancel);
			if (
				!(audio.samples instanceof Float32Array) ||
				!audio.samples.length ||
				(audio.sampleRate !== 16000 && audio.sampleRate !== 24000) ||
				!audio.samples.every(Number.isFinite)
			) {
				reject(new Error("Invalid speech audio"));
			} else resolve(audio);
		});
		child.postMessage(segment);
	});
}

/** One bounded request at a time. Never hold a native session between readings. */
export async function readSpeech(request: ReadingRequest, event?: IpcMainInvokeEvent): Promise<ReadingReply> {
	if (!event || !isWorkbenchMainFrame(event) || !request) throw new Error("Invalid reading source");
	const root = app.isPackaged ? app.getPath("userData") : join(app.getAppPath(), ".local");
	if (request.action === "checkUpdate") {
		return { state: "release", pack: await availablePack(root, "tts", (url, init) => net.fetch(url, init)) };
	}
	if (request.action === "status") {
		if (current?.percent !== undefined) return { state: "installing", percent: current.percent };
		const paths = await installedPaths(root, "tts");
		return paths && (current?.worker || (await verified(paths)))
			? { state: "ready", pack: packInfo(paths) }
			: { state: "missing" };
	}
	const { id } = request;
	if (typeof id !== "string" || !id || id.length > 64) throw new Error("Invalid reading id");
	const owns = current && current.id === id && current.owner === event.sender;
	if (request.action === "cancel") {
		if (owns) current?.stop();
		return { state: "cancelled" };
	}
	if (request.action !== "install" && request.action !== "synthesize")
		throw new Error("Invalid reading operation");
	if (current && (!owns || current.busy || request.action === "install")) throw new Error("Reading busy");
	if (request.action === "synthesize") {
		const { text, lang, speed, last } = request;
		if (
			typeof text !== "string" ||
			!text.trim() ||
			text.length > 120 ||
			text.includes("\0") ||
			(lang !== "zh" && lang !== "en") ||
			!Number.isFinite(speed) ||
			speed < 0.8 ||
			speed > 1.2 ||
			typeof last !== "boolean"
		) {
			throw new Error("Invalid speech segment");
		}
	}
	const op = current ?? begin(id, event.sender);
	const { signal } = op.abort;
	op.busy = true;
	clearTimeout(op.timer);
	op.timer = setTimeout(op.stop, request.action === "install" ? 300_000 : 45_000);
	let more = false;
	try {
		if (request.action === "install") {
			op.percent = 0;
			const paths = await installLatest(
				root,
				"tts",
				(url, init) => net.fetch(url, init),
				signal,
				(p) => {
					op.percent = p;
				},
			);
			return { state: "ready", pack: packInfo(paths) };
		}
		const paths = await installedPaths(root, "tts");
		if (!paths || (!op.worker && !(await verified(paths)))) return { state: "missing" };
		signal.throwIfAborted();
		const { text, lang, speed, last } = request;
		const audio = await synthesize(op, paths, { text, lang, speed });
		signal.throwIfAborted();
		more = !last;
		return { state: "audio", ...audio };
	} catch (error) {
		if (signal.aborted) return { state: "cancelled" };
		throw error;
	} finally {
		op.busy = false;
		if (!more) op.stop();
		else {
			clearTimeout(op.timer);
			op.timer = setTimeout(op.stop, 30_000);
		}
	}
}

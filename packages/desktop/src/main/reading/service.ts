import { join } from "node:path";
import type { ReadingAudio, ReadingReply, ReadingRequest, SpeechSegment } from "@percho/shared";
import { app, type IpcMainInvokeEvent, net, utilityProcess, type WebContents } from "electron";
import { installPack, packDirectory, verified } from "../dictation/pack";
import { releaseIdleDictation } from "../dictation/service";
import { isWorkbenchMainFrame } from "../workbench-window";
import { KOKORO_URL, kokoroPack } from "./pack";

interface Operation {
	id: string;
	owner: WebContents;
	abort: AbortController;
	percent?: number;
	worker?: Electron.UtilityProcess;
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

function synthesize(op: Operation, dir: string, segment: SpeechSegment) {
	if (!op.worker) {
		releaseIdleDictation();
		const args = [dir];
		if (app.isPackaged) args.push(join(process.resourcesPath, "dictation-runtime", "sherpa-onnx-node"));
		op.worker = utilityProcess.fork(join(import.meta.dirname, "reading-worker.mjs"), args, {
			serviceName: "Percho Reading",
			// The native tokenizer may print unrecognized words from private replies.
			stdio: "ignore",
		});
		op.worker.once("exit", op.stop);
	}
	const child = op.worker;
	return new Promise<ReadingAudio>((resolve, reject) => {
		const { signal } = op.abort;
		const cancel = () => reject(new Error("Speech synthesis interrupted"));
		signal.addEventListener("abort", cancel, { once: true });
		child.once("message", (audio: ReadingAudio) => {
			signal.removeEventListener("abort", cancel);
			if (!(audio.samples instanceof Float32Array) || !audio.samples.length || audio.sampleRate !== 24000) {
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
	const dir = packDirectory(root, kokoroPack);
	if (request.action === "status") {
		if (current?.percent !== undefined) return { state: "installing", percent: current.percent };
		return { state: current?.worker || (await verified(dir, kokoroPack)) ? "ready" : "missing" };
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
		const { text, sid, speed, last } = request;
		if (
			typeof text !== "string" ||
			!text.trim() ||
			text.length > 120 ||
			text.includes("\0") ||
			!Number.isInteger(sid) ||
			sid < 0 ||
			sid > 102 ||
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
		if (request.action === "install") op.percent = 0;
		if (!op.worker && !(await verified(dir, kokoroPack))) {
			signal.throwIfAborted();
			if (request.action !== "install") return { state: "missing" };
			const response = await net.fetch(KOKORO_URL, { signal, credentials: "omit" });
			if (!response.ok || !response.body) throw new Error("Reading download failed");
			await installPack(
				root,
				response.body,
				signal,
				(p) => {
					op.percent = p;
				},
				kokoroPack,
			);
		}
		signal.throwIfAborted();
		if (request.action !== "synthesize") return { state: "ready" };
		const { text, sid, speed, last } = request;
		const audio = await synthesize(op, dir, { text, sid, speed });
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

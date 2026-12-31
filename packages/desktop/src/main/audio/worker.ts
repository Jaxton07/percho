import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import type { SpeechSegment } from "@percho/shared";
import type { AudioPaths, Feature } from "./pack";

// Protocol 1, one outstanding frame per worker. Never send microphone data or text via argv.
export function spawnAudio(paths: AudioPaths, kind: Feature) {
	// Protocol 1 PCM has no rate header. Only Linxi supports native 24 kHz.
	const sampleRate = kind === "tts" && paths.model.name === "mili-linxi" ? 24000 : 16000;
	const child = spawn(paths.binary, [kind, paths.model.dir], {
		stdio: ["pipe", "pipe", "ignore"],
		windowsHide: true,
	});
	const events = new EventEmitter();
	const header = Buffer.alloc(4);
	let offset = 0;
	let frame: Buffer | undefined;
	let busy = false;
	const kill = () => child.kill();
	child.on("error", kill);
	child.stdin.on("error", kill);
	child.stdout.on("error", kill);
	child.once("close", () => events.emit("exit"));
	child.stdout.on("data", (chunk: Buffer) => {
		if (!busy) return kill();
		if (!frame) {
			const copied = chunk.copy(header, offset);
			offset += copied;
			if (offset < 4) return;
			const size = header.readUInt32LE();
			if (kind === "tts" ? !size || size % 4 || size > sampleRate * 180 * 4 : size > 1024 * 1024)
				return kill();
			frame = Buffer.alloc(size);
			offset = 0;
			chunk = chunk.subarray(copied);
		}
		if (offset + chunk.length > frame.length) return kill();
		offset += chunk.copy(frame, offset);
		if (offset !== frame.length) return;
		const data = frame;
		frame = undefined;
		busy = false;
		offset = 0;
		if (kind === "asr") events.emit("message", data.toString("utf8"));
		else
			events.emit("message", {
				samples: new Float32Array(data.buffer, data.byteOffset, data.length / 4),
				sampleRate,
			});
	});
	return Object.assign(events, {
		kill,
		postMessage(message: SpeechSegment | "start" | "finish" | Float32Array) {
			if (busy) throw new Error("Audio worker busy");
			busy = true;
			const data =
				message instanceof Float32Array
					? Buffer.from(message.buffer, message.byteOffset, message.byteLength)
					: Buffer.from(
							typeof message === "string"
								? message
								: JSON.stringify(sampleRate === 24000 ? { ...message, sampleRate } : message),
						);
			const length = Buffer.alloc(4);
			length.writeUInt32LE(data.length);
			child.stdin.write(Buffer.concat([length, data]));
		},
	});
}

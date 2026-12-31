import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { audioPaths } from "./pack";
import { spawnAudio } from "./worker";

const spawn = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (importOriginal) => ({
	...(await importOriginal<typeof import("node:child_process")>()),
	spawn,
}));

it.each([
	["mili-linxi", 24000],
	["matcha-cpu", 16000],
	["matcha-calibrated8", 16000],
] as const)("matches the PCM request and playback rate for %s", (model, sampleRate) => {
	const paths = audioPaths("/test", "tts", "darwin-arm64");
	paths.model.name = model;
	const child = Object.assign(new EventEmitter(), {
		stdin: new PassThrough(),
		stdout: new PassThrough(),
		kill: vi.fn(),
	});
	spawn.mockReturnValueOnce(child);
	const worker = spawnAudio(paths, "tts");
	const reply = vi.fn();
	worker.once("message", reply);
	const segment = { text: "你好", lang: "zh", speed: 1 } as const;
	worker.postMessage(segment);
	const request: Buffer = child.stdin.read();
	expect(request.readUInt32LE()).toBe(request.length - 4);
	expect(JSON.parse(request.subarray(4).toString())).toEqual(
		sampleRate === 24000 ? { ...segment, sampleRate } : segment,
	);
	const pcm = Buffer.alloc(8);
	pcm.writeUInt32LE(4);
	pcm.writeFloatLE(0.25, 4);
	child.stdout.write(pcm.subarray(0, 2));
	child.stdout.write(pcm.subarray(2));
	expect(reply).toHaveBeenCalledWith({ samples: new Float32Array([0.25]), sampleRate });
	expect(child.kill).not.toHaveBeenCalled();
});

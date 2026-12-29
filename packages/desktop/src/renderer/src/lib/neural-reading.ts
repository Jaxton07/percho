import { pausePlayback } from "./audio";
import { type ReadingPreferences, speaker } from "./reading-voices";
import { spokenChunks } from "./spoken-text";

// Schedule cleanly across segment boundaries and synthesize at most one segment ahead.
export async function playNeural(markdown: string, prefs: ReadingPreferences, signal: AbortSignal) {
	const id = crypto.randomUUID();
	const steps = spokenChunks(markdown, true);
	if (!steps.length) throw new Error("No readable text");
	let context: AudioContext | undefined;
	let endAt = 0;
	let playing: Promise<void> | undefined;
	let finished = false;
	function stop() {
		if (!finished) void window.pi.readSpeech({ action: "cancel", id }).catch(() => {});
		void context?.close().catch(() => {});
	}
	signal.addEventListener("abort", stop, { once: true });
	try {
		for (const [index, step] of steps.entries()) {
			signal.throwIfAborted();
			const last = index === steps.length - 1;
			const result = await window.pi.readSpeech({
				action: "synthesize",
				id,
				last,
				text: step.text,
				speed: prefs.rate,
				sid: speaker(prefs, step.lang),
			});
			signal.throwIfAborted();
			if (result.state === "missing" && index === 0) {
				finished = true;
				return "missing";
			}
			if (result.state !== "audio") throw new Error("No synthesized audio");
			finished = last;
			if (!context) {
				pausePlayback();
				context = new AudioContext();
				await context.resume();
				signal.throwIfAborted();
			}
			const buffer = context.createBuffer(1, result.samples.length, result.sampleRate);
			buffer.getChannelData(0).set(result.samples);
			const source = context.createBufferSource();
			source.buffer = buffer;
			source.connect(context.destination);
			const ended = new Promise<void>((resolve) => {
				const done = () => {
					signal.removeEventListener("abort", done);
					resolve();
				};
				source.onended = done;
				signal.addEventListener("abort", done, { once: true });
			});
			const start = Math.max(context.currentTime, endAt);
			source.start(start);
			endAt = start + buffer.duration + 0.08;
			await playing;
			playing = ended;
		}
		await playing;
		return "played";
	} finally {
		signal.removeEventListener("abort", stop);
		if (!signal.aborted) stop();
	}
}

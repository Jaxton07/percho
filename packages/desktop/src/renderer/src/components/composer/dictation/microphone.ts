import processor from "./processor.js?url&no-inline";

export interface Microphone {
	flush(): Promise<void>;
	close(): void;
}

/** Keep only one short PCM block on the audio thread. Never write a recording to disk. */
export async function openMicrophone(
	signal: AbortSignal,
	onBlock: (samples: Float32Array) => void,
	onError: () => void,
): Promise<Microphone> {
	const stream = await navigator.mediaDevices.getUserMedia({
		audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
		video: false,
	});
	let context: AudioContext | undefined;
	let node: AudioWorkletNode | undefined;
	let drained: (() => void) | undefined;
	let closed = false;
	const close = () => {
		if (closed) return;
		closed = true;
		signal.removeEventListener("abort", close);
		for (const track of stream.getTracks()) track.stop();
		node?.port.close();
		node?.disconnect();
		void context?.close().catch(() => {});
		drained?.();
	};
	try {
		signal.throwIfAborted();
		signal.addEventListener("abort", close, { once: true });
		context = new AudioContext({ sampleRate: 16000 });
		await context.audioWorklet.addModule(processor);
		signal.throwIfAborted();
		node = new AudioWorkletNode(context, "percho-dictation");
		node.port.onmessage = ({ data }) => {
			if (closed) return;
			if (data === null) drained?.();
			else onBlock(data);
		};
		node.onprocessorerror = onError;
		const track = stream.getAudioTracks()[0];
		if (!track || track.readyState === "ended") throw new Error("No microphone");
		track.onended = onError;
		context.createMediaStreamSource(stream).connect(node).connect(context.destination);
		await context.resume();
		signal.throwIfAborted();
		return {
			close,
			flush: () =>
				new Promise<void>((resolve, reject) => {
					const timeout = setTimeout(() => reject(new Error("Microphone did not drain")), 1500);
					drained = () => {
						clearTimeout(timeout);
						resolve();
					};
					node?.port.postMessage("flush");
				}),
		};
	} catch (error) {
		close();
		throw error;
	}
}

// Runs on Chromium's audio thread at the AudioContext rate (16 kHz). No monitoring output.
class DictationProcessor extends AudioWorkletProcessor {
	constructor() {
		super();
		this.buffer = new Float32Array(2048);
		this.offset = 0;
		this.stopped = false;
		this.port.onmessage = () => {
			this.stopped = true;
			if (this.offset) this.port.postMessage(this.buffer.slice(0, this.offset));
			this.port.postMessage(null);
		};
	}
	process(inputs) {
		if (this.stopped) return false;
		const input = inputs[0]?.[0];
		if (!input) return true;
		for (const value of input) {
			this.buffer[this.offset++] = value;
			if (this.offset === this.buffer.length) {
				this.port.postMessage(this.buffer);
				this.offset = 0;
			}
		}
		return true;
	}
}
registerProcessor("percho-dictation", DictationProcessor);

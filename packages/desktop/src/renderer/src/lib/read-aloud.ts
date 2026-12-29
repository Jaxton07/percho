import { pausePlayback } from "./audio";
import { playNeural } from "./neural-reading";
import { chooseVoice, type ReadingPreferences, readingPreferences } from "./reading-voices";
import { spokenChunks } from "./spoken-text";

export { spokenChunks } from "./spoken-text";

let current: (() => void) | undefined;
let dictating = false;
export function setDictating(active: boolean) {
	dictating = active;
}
export function stopReading() {
	current?.();
}

// Require an explicitly installed voice. The browser's implicit default may use the network.
export function readAloud(
	markdown: string,
	done: (failed: boolean) => void,
	preferences: ReadingPreferences = readingPreferences(),
) {
	stopReading();
	if (dictating) {
		done(false);
		return () => {};
	}
	const synth = window.speechSynthesis;
	const controller = new AbortController();
	let usingSystem = false;
	let steps: ReturnType<typeof spokenChunks> = [];
	let timer: ReturnType<typeof setTimeout> | undefined;
	const end = (failed = false) => {
		if (current !== end) return;
		current = undefined;
		clearTimeout(timer);
		controller.abort();
		if (usingSystem) {
			synth?.removeEventListener("voiceschanged", begin);
			synth?.cancel();
		}
		done(failed);
	};
	current = end;
	function begin() {
		if (current !== end) return;
		const voices = synth.getVoices();
		if (!voices.length) return;
		clearTimeout(timer);
		synth.removeEventListener("voiceschanged", begin);
		const zh = chooseVoice(voices, "zh", preferences.zh),
			en = chooseVoice(voices, "en", preferences.en);
		let index = 0;
		const next = () => {
			if (current !== end) return;
			const step = steps[index++];
			if (!step) return end();
			const voice = step.lang === "zh" ? zh : en;
			if (!voice) return end(true);
			try {
				const utterance = new SpeechSynthesisUtterance(step.text);
				utterance.voice = voice;
				utterance.lang = voice.lang;
				utterance.rate = preferences.rate;
				utterance.onend = next;
				utterance.onerror = () => end(true);
				synth.speak(utterance);
			} catch {
				end(true);
			}
		};
		pausePlayback();
		next();
	}
	function system() {
		if (current !== end) return;
		steps = spokenChunks(markdown);
		if (!synth || !steps.length) return end(true);
		usingSystem = true;
		// Chromium may publish voices asynchronously on the first click.
		synth.addEventListener("voiceschanged", begin);
		timer = setTimeout(() => end(true), 2500);
		begin();
	}
	if (preferences.engine !== "system" && typeof window.pi?.readSpeech === "function") {
		void playNeural(markdown, preferences, controller.signal).then(
			(result) => (result === "missing" ? system() : end()),
			() => end(true),
		);
	} else system();
	return end;
}

export type ReadingLanguage = "zh" | "en";
export interface ReadingPreferences {
	zh: string;
	en: string;
	rate: number;
	engine?: "system" | "kokoro";
	neuralZh?: number;
	neuralEn?: number;
}

// Speaker IDs belong to the v1.1 Chinese/English voice bank.
export const neuralVoices = { zh: [19, 58, 71], en: [0, 1, 2] } as const;
export function speaker(prefs: ReadingPreferences, lang: ReadingLanguage) {
	const id = lang === "zh" ? prefs.neuralZh : prefs.neuralEn;
	const choices: readonly number[] = neuralVoices[lang];
	return id !== undefined && choices.includes(id) ? id : neuralVoices[lang][0];
}

const key = "percho.read-aloud.v1";
export const readingRates = [0.8, 0.9, 0.95, 1, 1.05, 1.1, 1.2];

export function readingPreferences(): ReadingPreferences {
	const defaults = { zh: "", en: "", rate: 0.95 };
	try {
		const saved = JSON.parse(localStorage.getItem(key) ?? "null");
		return {
			engine: saved?.engine === "system" ? "system" : "kokoro",
			neuralZh: saved?.neuralZh,
			neuralEn: saved?.neuralEn,
			zh: typeof saved?.zh === "string" ? saved.zh : "",
			en: typeof saved?.en === "string" ? saved.en : "",
			rate: readingRates.includes(saved?.rate) ? saved.rate : defaults.rate,
		};
	} catch {
		return defaults;
	}
}
export function saveReadingPreferences(preferences: ReadingPreferences) {
	localStorage.setItem(key, JSON.stringify(preferences));
}

export function voiceKey(voice: SpeechSynthesisVoice) {
	return JSON.stringify([voice.lang, voice.voiceURI || voice.name]);
}

// macOS includes character and sound-effect voices in the same language list.
// Prefer a narrator, even when e.g. Albert appears first in the en-US array.
const character =
	/^(?:Albert|Bad News|Bahh|Bells|Boing|Bubbles|Cellos|Eddy|Flo|Fred|Good News|Grandma|Grandpa|Jester|Junior|Kathy|Organ|Ralph|Reed|Rocko|Sandy|Shelley|Superstar|Trinoids|Whisper|Wobble|Zarvox)(?:\s|$)/i;
function score(voice: SpeechSynthesisVoice, lang: ReadingLanguage) {
	const name = voice.name ?? "";
	const quality = /premium|enhanced|natural|neural|高品质|优质|增强|自然|進階|增強|高級/i.test(name);
	const narrator =
		/^(?:婷婷|Tingting|美嘉|Meijia|Samantha|Daniel|Karen|Ava|Allison|Alex|Serena)(?:\s|$)/i.test(name);
	const region = lang === "zh" ? /^zh[-_](?:cn|hans)/i : /^en[-_]us/i;
	return (
		(character.test(name) ? -100 : 0) +
		(quality ? 40 : 0) +
		(region.test(voice.lang) ? 12 : 0) +
		(voice.default ? 8 : 0) +
		(narrator ? 4 : 0)
	);
}

export function localVoices(voices: SpeechSynthesisVoice[], lang: ReadingLanguage) {
	const language = lang === "zh" ? /^zh(?:[-_](?:cn|hans|tw|hant[-_]tw)(?:[-_]|$)|$)/i : /^en(?:[-_]|$)/i;
	const matches = new Map<string, SpeechSynthesisVoice>();
	for (const voice of voices) {
		if (voice.localService && language.test(voice.lang)) matches.set(voiceKey(voice), voice);
	}
	return [...matches.values()].sort((a, b) => score(b, lang) - score(a, lang));
}

export function chooseVoice(voices: SpeechSynthesisVoice[], lang: ReadingLanguage, preferred: string) {
	const candidates = localVoices(voices, lang);
	return candidates.find((v) => voiceKey(v) === preferred) ?? candidates[0];
}

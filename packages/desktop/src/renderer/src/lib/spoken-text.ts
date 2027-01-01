import type { ReadingLanguage } from "./reading-voices";

const han = /\p{Script=Han}/u;
const sentences = new Intl.Segmenter("zh", { granularity: "sentence" });
const words = new Intl.Segmenter("en", { granularity: "word" });
type Phrase = { lang: ReadingLanguage; text: string };

// Keep short product names and initials with the surrounding Chinese. A whole
// English clause is easier to understand with its own narrator.
function* phrases(sentence: string): Generator<Phrase> {
	if (!han.test(sentence)) {
		yield { lang: "en", text: sentence };
		return;
	}
	let offset = 0;
	for (const match of sentence.matchAll(/[A-Za-z][^\p{Script=Han}，。！？；：、]*/gu)) {
		const text = match[0];
		const count = text.match(/[A-Za-z]+(?:['’-][A-Za-z]+)*/g)?.length ?? 0;
		if (count < 3 && !(count === 2 && /[：，；]\s*$/u.test(sentence.slice(0, match.index)))) continue;
		const before = sentence.slice(offset, match.index);
		if (before.trim()) yield { lang: "zh", text: before };
		offset = match.index + text.length;
		const punctuation = sentence.slice(offset).match(/^[。！？；，]+/u)?.[0] ?? "";
		offset += punctuation.length;
		yield { lang: "en", text: text.trimEnd() + punctuation };
	}
	if (offset < sentence.length) yield { lang: "zh", text: sentence.slice(offset) };
}

// Split long runs at punctuation or a word boundary. Do not cut a decimal,
// an abbreviation or a surrogate pair just because it crosses a buffer edge.
function* bounded(text: string, maxChars: number, balance: boolean) {
	while (text.length > maxChars) {
		// Avoid an isolated last word when a sentence barely exceeds one audio buffer.
		const target = balance && text.length <= maxChars * 2 ? Math.ceil(text.length / 2) : maxChars;
		let end = 0,
			pause = 0,
			nearest = 0;
		for (const word of words.segment(text.slice(0, maxChars + 1))) {
			const next = word.index + word.segment.length;
			if (next > maxChars) break;
			end = next;
			if (Math.abs(next - target) < Math.abs(nearest - target)) nearest = next;
			if (
				/^[，,；;：:]$/u.test(word.segment) &&
				(!balance ||
					(next >= maxChars / 3 &&
						text.length - next >= maxChars / 4 &&
						Math.abs(next - target) < Math.abs(pause - target)))
			)
				pause = next;
		}
		let cut = balance ? pause || nearest || end || maxChars : pause >= maxChars / 2 ? pause : end || maxChars;
		if ((text.codePointAt(cut - 1) ?? 0) > 0xffff) cut--;
		yield text.slice(0, cut).trim();
		text = text.slice(cut).trimStart();
	}
	if (text) yield text;
}

export function spokenChunks(markdown: string, neural = false): Phrase[] {
	const chunks: Phrase[] = [];
	let fence: string | undefined;
	for (const line of markdown.split(/\r?\n/)) {
		const marker = line.trimStart().match(/^(`{3,}|~{3,})/)?.[1];
		if (fence) {
			if (marker?.startsWith(fence)) fence = undefined;
			continue;
		}
		if (marker) {
			fence = marker;
			continue;
		}
		if (/^(?: {4}|\t)/.test(line)) continue;
		const text = line
			.replace(/^\s*(?:#{1,6}|>|[-+*]|\d+[.)])\s+/, "")
			.replace(/!\[[^\]]*\]\([^)]*\)/g, "")
			.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
			.replace(/https?:\/\/[^\s，。！？；]+/g, "")
			.replace(/[`*_~|]/g, " ")
			.replace(/\s+/g, " ")
			.trim();
		// One utterance can contain multiple related sentences. This preserves
		// the system voice's own pacing and avoids a restart after every period.
		let previous: Phrase | undefined;
		for (const { segment } of sentences.segment(text)) {
			for (const phrase of phrases(segment)) {
				if (!/[\p{L}\d]/u.test(phrase.text)) continue;
				// A neural segment must finish inference before playback can begin.
				const maxChars = neural ? (phrase.lang === "zh" ? 24 : 80) : 180;
				for (const part of bounded(phrase.text.trim(), maxChars, neural)) {
					if (!part || (neural && !/[\p{L}\d]/u.test(part))) continue;
					const gap = previous && !/[。？！]$/u.test(previous.text) ? " " : "";
					if (previous?.lang === phrase.lang && previous.text.length + gap.length + part.length <= maxChars) {
						previous.text += gap + part;
					} else {
						previous = { lang: phrase.lang, text: part };
						chunks.push(previous);
					}
				}
			}
		}
	}
	return chunks;
}

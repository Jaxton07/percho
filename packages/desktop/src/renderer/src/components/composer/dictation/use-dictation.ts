import { type RefObject, useCallback, useLayoutEffect, useRef, useState } from "react";
import { getPi } from "../../../api";
import { pausePlayback } from "../../../lib/audio";
import { setDictating } from "../../../lib/read-aloud";
import { openAudioDownload, useAudioPacks } from "../../../stores/audio-packs";
import { pushToast } from "../../../stores/toasts";
import type { ComposerEditorHandle } from "../ComposerEditor";
import { type Microphone, openMicrophone } from "./microphone";

type Range = ReturnType<ComposerEditorHandle["selectionRange"]>;
type View =
	| { phase: "idle" | "starting"; range?: undefined }
	| { phase: "listening" | "finishing"; range: Range };

function separateWords(draft: string, { start, end }: Range, text: string) {
	if (!text || start !== end) return text;
	const before = /[a-z0-9]$/i.test(draft.slice(0, start)) && /^[a-z0-9]/i.test(text);
	const after = /[a-z0-9]$/i.test(text) && /^[a-z0-9]/i.test(draft.slice(end));
	return (before ? " " : "") + text + (after ? " " : "");
}

interface Run {
	draft: string;
	range: Range;
	id: string;
	abort: AbortController;
	mic?: Microphone;
	queue: Promise<void>;
	backlog: number;
	finishing: boolean;
}

export function useDictation(
	identity: string,
	disabled: boolean,
	editor: RefObject<ComposerEditorHandle | null>,
	draft: string,
) {
	const [{ phase, range }, setView] = useState<View>({ phase: "idle" });
	const restore = useRef<{ range: Range; text?: string } | null>(null);
	const [preview, setPreview] = useState("");
	const [seconds, setSeconds] = useState(0);
	const meter = useRef<HTMLDivElement>(null);
	const active = useRef<Run | null>(null);

	const release = useCallback((run: Run, notify = true) => {
		if (active.current !== run) return;
		active.current = null;
		run.abort.abort();
		setPreview("");
		if (notify)
			void getPi()
				.dictate({ action: "cancel", id: run.id })
				.catch(() => {});
	}, []);
	const cancel = useCallback(() => {
		if (active.current) {
			if (active.current.mic && !document.hidden) restore.current = { range: active.current.range };
			release(active.current);
		}
		setView({ phase: "idle" });
	}, [release]);
	function fail(run: Run, reason: "dictation.failed" | "dictation.microphone") {
		if (active.current !== run) return;
		cancel();
		pushToast("error", reason);
	}

	async function finish() {
		const run = active.current;
		if (!run?.mic || run.finishing) return;
		run.finishing = true;
		setView({ phase: "finishing", range: run.range });
		try {
			await run.mic.flush();
			run.mic.close();
			await run.queue;
			if (active.current !== run) return;
			const result = await getPi().dictate({ action: "finish", id: run.id });
			if (active.current !== run) return;
			if (result.state !== "text") throw new Error("No result");
			restore.current = { range: run.range, text: result.text };
			if (!result.text) pushToast("info", "dictation.empty");
			release(run, false);
			setView({ phase: "idle" });
		} catch {
			fail(run, "dictation.failed");
		}
	}

	function accept(run: Run, samples: Float32Array) {
		if (active.current !== run) return;
		if (meter.current) {
			let power = 0;
			for (const v of samples) power += v * v;
			const level = Math.min(1, Math.sqrt(power / samples.length) * 12);
			meter.current.style.setProperty("--level", String(level));
		}
		// Serialize IPC and bound the queue even if the native process gets stuck.
		run.backlog += samples.length;
		if (run.backlog > 16000 * 10) return fail(run, "dictation.failed");
		run.queue = run.queue
			.then(async () => {
				if (active.current !== run) return;
				const reply = await getPi().dictate({ action: "audio", id: run.id, samples });
				run.backlog -= samples.length;
				if (reply.state !== "text") throw new Error("No stream");
				if (active.current === run) setPreview(reply.text);
			})
			.catch(() => fail(run, "dictation.failed"));
	}

	async function start() {
		if (active.current || disabled || !editor.current) return;
		if (useAudioPacks.getState().asr.phase === "installing") return openAudioDownload("asr");
		const run: Run = {
			draft,
			range: editor.current.selectionRange(),
			id: crypto.randomUUID(),
			abort: new AbortController(),
			queue: Promise.resolve(),
			backlog: 0,
			finishing: false,
		};
		const { id, abort } = run;
		active.current = run;
		setDictating(true);
		abort.signal.addEventListener("abort", () => setDictating(false), { once: true });
		setSeconds(0);
		setPreview("");
		setView({ phase: "starting" });
		let opening = false;
		try {
			const result = await getPi().dictate({ action: "start", id });
			if (active.current !== run) return;
			if (result.state === "missing") {
				release(run, false);
				setView({ phase: "idle" });
				openAudioDownload("asr");
				return;
			}
			if (result.state !== "ready") throw new Error("No recognizer");
			pausePlayback();
			opening = true;
			run.mic = await openMicrophone(
				abort.signal,
				(samples) => accept(run, samples),
				() => fail(run, "dictation.microphone"),
			);
			if (active.current !== run) {
				run.mic.close();
				return;
			}
			setView({ phase: "listening", range: run.range });
			const started = performance.now();
			const interval = window.setInterval(() => {
				if (run.finishing) return;
				const elapsed = Math.floor((performance.now() - started) / 1000);
				setSeconds(elapsed);
				if (elapsed >= 300) void finish();
			}, 1000);
			abort.signal.addEventListener("abort", () => window.clearInterval(interval), { once: true });
		} catch {
			fail(run, opening ? "dictation.microphone" : "dictation.failed");
		}
	}

	// biome-ignore lint/correctness/useExhaustiveDependencies: session/generation changes invalidate every pending microphone callback
	useLayoutEffect(() => {
		setView({ phase: "idle" });
		const key = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || !active.current) return;
			event.preventDefault();
			event.stopPropagation();
			cancel();
		};
		const hidden = () => {
			if (document.hidden && active.current) cancel();
		};
		window.addEventListener("keydown", key, true);
		document.addEventListener("visibilitychange", hidden);
		return () => {
			restore.current = null;
			window.removeEventListener("keydown", key, true);
			document.removeEventListener("visibilitychange", hidden);
			if (active.current) release(active.current);
		};
	}, [identity, disabled, cancel, release]);

	// A replacement draft (e.g. from an extension) invalidates the captured offsets.
	useLayoutEffect(() => {
		if (active.current && active.current.draft !== draft) {
			release(active.current);
			setView({ phase: "idle" });
		}
	}, [draft, release]);

	// Keep Lexical mounted for undo, but restore focus only once its editable DOM is visible again.
	useLayoutEffect(() => {
		const pending = restore.current;
		if (phase !== "idle" || !pending || !editor.current) return;
		restore.current = null;
		const { start, end } = pending.range;
		if (pending.text) {
			editor.current.replaceText(start, end, separateWords(draft, pending.range, pending.text));
			editor.current.focus();
		} else editor.current.focus(pending.range);
	}, [phase, draft, editor]);
	const busy = phase !== "idle";
	return {
		phase,
		range,
		preview: range ? separateWords(draft, range, preview) : "",
		seconds,
		meter,
		busy,
		cancel,
		start,
		finish,
	};
}

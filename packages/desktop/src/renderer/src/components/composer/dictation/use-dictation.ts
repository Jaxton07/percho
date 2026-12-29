import { type RefObject, useLayoutEffect, useRef, useState } from "react";
import { getPi } from "../../../api";
import { pausePlayback } from "../../../lib/audio";
import { setDictating, stopReading } from "../../../lib/read-aloud";
import { pushToast } from "../../../stores/toasts";
import type { ComposerEditorHandle } from "../ComposerEditor";
import { type Microphone, openMicrophone } from "./microphone";

type Phase = "idle" | "missing" | "installing" | "starting" | "listening" | "finishing";
interface Run {
	id: string;
	abort: AbortController;
	mic?: Microphone;
	queue: Promise<void>;
	backlog: number;
	finishing: boolean;
	installing: boolean;
}

export function useDictation(
	identity: string,
	disabled: boolean,
	editor: RefObject<ComposerEditorHandle | null>,
) {
	const [phase, setPhase] = useState<Phase>("idle");
	const [preview, setPreview] = useState("");
	const [percent, setPercent] = useState(0);
	const [seconds, setSeconds] = useState(0);
	const meter = useRef<HTMLDivElement>(null);
	const active = useRef<Run | null>(null);
	const missing = useRef(false);

	function release(run: Run, notify = true) {
		if (active.current !== run) return;
		active.current = null;
		run.abort.abort();
		setPreview("");
		if (notify)
			void getPi()
				.dictate({ action: "cancel", id: run.id })
				.catch(() => {});
	}
	function cancel() {
		missing.current = false;
		if (active.current) release(active.current);
		setPhase("idle");
	}
	function fail(run: Run, reason: "dictation.failed" | "dictation.microphone" | "dictation.downloadFailed") {
		if (active.current !== run) return;
		cancel();
		pushToast("error", reason);
	}

	async function finish() {
		const run = active.current;
		if (!run?.mic || run.finishing) return;
		run.finishing = true;
		setPhase("finishing");
		try {
			await run.mic.flush();
			run.mic.close();
			await run.queue;
			if (active.current !== run) return;
			const result = await getPi().dictate({ action: "finish", id: run.id });
			if (active.current !== run) return;
			if (result.state !== "text") throw new Error("No result");
			const target = editor.current;
			if (target && result.text) {
				const { start, end } = target.selectionRange();
				target.replaceText(start, end, result.text, { keepFocus: true, separateWords: true });
				target.focus();
			} else pushToast("info", "dictation.empty");
			release(run, false);
			setPhase("idle");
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
			meter.current.style.transform = `scaleX(${Math.max(0.04, level)})`;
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

	async function start(install = false) {
		if (active.current || disabled) return;
		const run: Run = {
			id: crypto.randomUUID(),
			abort: new AbortController(),
			queue: Promise.resolve(),
			backlog: 0,
			finishing: false,
			installing: install,
		};
		const { id, abort } = run;
		missing.current = false;
		active.current = run;
		setPercent(0);
		setSeconds(0);
		setPreview("");
		setPhase(install ? "installing" : "starting");
		let opening = false;
		try {
			if (install) {
				const polling = window.setInterval(() => {
					void getPi()
						.dictate({ action: "progress", id })
						.then((result) => {
							if (active.current === run && result.state === "installing") setPercent(result.percent);
						})
						.catch(() => {});
				}, 400);
				abort.signal.addEventListener("abort", () => window.clearInterval(polling), { once: true });
			}
			const result = await getPi().dictate({ action: install ? "install" : "start", id });
			if (active.current !== run) return;
			if (result.state === "missing" || result.state === "installed") {
				release(run, false);
				missing.current = result.state === "missing";
				setPhase(result.state === "missing" ? "missing" : "idle");
				if (result.state === "installed") pushToast("info", "dictation.installed");
				return;
			}
			if (result.state !== "ready") throw new Error("No recognizer");
			stopReading();
			pausePlayback();
			setDictating(true);
			abort.signal.addEventListener("abort", () => setDictating(false), { once: true });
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
			editor.current?.focus();
			setPhase("listening");
			const started = performance.now();
			const interval = window.setInterval(() => {
				const elapsed = Math.floor((performance.now() - started) / 1000);
				setSeconds(elapsed);
				if (elapsed >= 300) void finish();
			}, 1000);
			abort.signal.addEventListener("abort", () => window.clearInterval(interval), { once: true });
		} catch {
			fail(run, install ? "dictation.downloadFailed" : opening ? "dictation.microphone" : "dictation.failed");
		}
	}

	// biome-ignore lint/correctness/useExhaustiveDependencies: session/generation changes invalidate every pending microphone callback
	useLayoutEffect(() => {
		missing.current = false;
		setPhase("idle");
		const key = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || (!active.current && !missing.current)) return;
			event.preventDefault();
			event.stopPropagation();
			cancel();
		};
		const hidden = () => {
			if (document.hidden && active.current && !active.current.installing) cancel();
		};
		window.addEventListener("keydown", key, true);
		document.addEventListener("visibilitychange", hidden);
		return () => {
			window.removeEventListener("keydown", key, true);
			document.removeEventListener("visibilitychange", hidden);
			if (active.current) release(active.current);
		};
	}, [identity, disabled]);
	const busy = phase !== "idle" && phase !== "missing";
	return { phase, preview, percent, seconds, meter, busy, cancel, start, finish };
}

import { AUDIO_DURATION, type AudioInput } from "@percho/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { useT } from "../../i18n";
import { audioTime, pausePlayback } from "../../lib/audio";
import { readBase64 } from "../../lib/image-attachment";

// Chromium records Opus. A mono PCM WAV keeps a 20-minute recording below
// the inline request limit and doesn't rely on WebM duration metadata.
async function recording(blob: Blob, name: string): Promise<AudioInput> {
	const rate = 16000;
	const decoded = await new OfflineAudioContext(1, 1, rate).decodeAudioData(await blob.arrayBuffer());
	const samples = decoded.getChannelData(0).subarray(0, rate * AUDIO_DURATION);
	const bytes = new Uint8Array(44 + samples.length * 2);
	const view = new DataView(bytes.buffer);
	const tag = (offset: number, text: string) => bytes.set(new TextEncoder().encode(text), offset);
	tag(0, "RIFF");
	view.setUint32(4, bytes.length - 8, true);
	tag(8, "WAVEfmt ");
	view.setUint32(16, 16, true);
	view.setUint16(20, 1, true);
	view.setUint16(22, 1, true);
	view.setUint32(24, rate, true);
	view.setUint32(28, rate * 2, true);
	view.setUint16(32, 2, true);
	view.setUint16(34, 16, true);
	tag(36, "data");
	view.setUint32(40, bytes.length - 44, true);
	samples.forEach((sample, i) => {
		view.setInt16(44 + 2 * i, Math.max(-1, Math.min(1, sample)) * 32767, true);
	});
	return {
		name: `${name}.wav`,
		duration: samples.length / rate,
		mimeType: "audio/wav",
		data: await readBase64(new Blob([bytes])),
	};
}
function outsideButton(event: React.PointerEvent<HTMLButtonElement>) {
	const r = event.currentTarget.getBoundingClientRect();
	return (
		event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom
	);
}
type Take = {
	pointer: number | "keyboard";
	outside: boolean;
	deliver: (clip: AudioInput, submit: boolean) => void;
	start?: number;
	stream?: MediaStream;
	context?: AudioContext;
	timer?: number;
	recorder?: MediaRecorder;
	result?: Promise<Blob>;
};
function stop(take: Take) {
	window.clearInterval(take.timer);
	if (take.recorder?.state === "recording") take.recorder.stop();
	for (const track of take.stream?.getTracks() ?? []) track.stop();
	void take.context?.close();
}
export function RecordButton({
	hasDraft,
	blocked,
	onBusy,
	onClip,
	feedback,
}: {
	hasDraft: boolean;
	blocked?: string;
	onBusy: (value: boolean) => void;
	onClip: (clip: AudioInput, submit: boolean) => void;
	feedback: (message: string) => void;
}) {
	const t = useT();
	const active = useRef<Take | null>(null);
	const [phase, setPhase] = useState<"idle" | "waiting" | "recording" | "cancel" | "finishing">("idle");
	const [level, setLevel] = useState([4, 8, 12, 8, 4]);
	const [elapsed, setElapsed] = useState(0);
	const alive = useRef(false);
	const label = hasDraft ? t("composer.recordDraft") : t("composer.recordAudio");
	const finishing = useRef(false);
	const cancel = useCallback(() => {
		const take = active.current;
		if (!take) return;
		active.current = null;
		stop(take);
		onBusy(false);
		setPhase("idle");
	}, [onBusy]);
	useEffect(() => {
		alive.current = true;
		const key = (e: KeyboardEvent) => {
			if (e.key === "Escape" && active.current) {
				e.preventDefault();
				e.stopImmediatePropagation();
				cancel();
			}
		};
		window.addEventListener("keydown", key, true);
		window.addEventListener("blur", cancel);
		return () => {
			alive.current = false;
			window.removeEventListener("keydown", key, true);
			window.removeEventListener("blur", cancel);
			cancel();
			onBusy(false);
		};
	}, [onBusy, cancel]);
	async function finish(limit = false) {
		const take = active.current;
		if (!take) return;
		if ((!limit && take.outside) || !take.recorder || !take.result || take.start === undefined) {
			if (!take.outside) feedback(t("composer.recordAudio"));
			cancel();
			return;
		}
		active.current = null;
		stop(take);
		finishing.current = true;
		setPhase("finishing");
		try {
			const blob = await take.result;
			if (!blob.size || performance.now() - take.start < 500) {
				feedback(t("composer.recordAudio"));
				return;
			}
			const clip = await recording(blob, t("composer.recording"));
			if (clip.duration < 0.5) {
				feedback(t("composer.recordAudio"));
				return;
			}
			const reachedLimit = limit || clip.duration >= AUDIO_DURATION;
			if (reachedLimit) feedback(t("composer.audioLimit"));
			take.deliver(clip, !reachedLimit && alive.current);
		} catch {
			feedback(t("composer.audioInvalid"));
		} finally {
			finishing.current = false;
			if (alive.current) {
				setPhase("idle");
				onBusy(false);
			}
		}
	}
	async function begin(pointer: Take["pointer"]) {
		if (active.current || finishing.current) return;
		if (blocked) {
			feedback(blocked);
			return;
		}
		const take: Take = { pointer, outside: false, deliver: onClip };
		active.current = take;
		setPhase("waiting");
		onBusy(true);
		try {
			const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 }, video: false });
			if (active.current !== take) {
				for (const track of stream.getTracks()) track.stop();
				return;
			}
			take.stream = stream;
			pausePlayback();
			const context = new AudioContext();
			take.context = context;
			const analyser = context.createAnalyser();
			analyser.fftSize = 256;
			context.createMediaStreamSource(stream).connect(analyser);
			const buffer = new Uint8Array(analyser.frequencyBinCount);
			const recorder = new MediaRecorder(stream, {
				mimeType: "audio/webm;codecs=opus",
				audioBitsPerSecond: 64000,
			});
			take.recorder = recorder;
			const chunks: Blob[] = [];
			take.result = new Promise((resolve) => {
				recorder.ondataavailable = (e) => chunks.push(e.data);
				recorder.onstop = () => resolve(new Blob(chunks, { type: recorder.mimeType }));
			});
			const lost = () => {
				if (active.current === take) {
					cancel();
					feedback(t("composer.micMissing"));
				}
			};
			recorder.onerror = lost;
			for (const track of stream.getTracks()) track.onended = lost;
			recorder.start(1000);
			const start = performance.now();
			take.start = start;
			setPhase(take.outside ? "cancel" : "recording");
			setElapsed(0);
			take.timer = window.setInterval(() => {
				if (active.current !== take) return;
				const seconds = (performance.now() - start) / 1000;
				if (seconds >= AUDIO_DURATION) {
					void finish(true);
					return;
				}
				setElapsed(seconds);
				analyser.getByteFrequencyData(buffer);
				setLevel(
					[1, 2, 4, 7, 12].map((bin, i) => 9 - 3 * Math.abs(i - 2) + Math.round((buffer[bin] ?? 0) / 32)),
				);
			}, 100);
		} catch (error) {
			if (active.current !== take) return;
			cancel();
			feedback(
				t(
					error instanceof DOMException && error.name === "NotAllowedError"
						? "composer.micDenied"
						: "composer.micMissing",
				),
			);
		}
	}
	const live = phase === "recording" || phase === "cancel";
	const hint =
		phase === "cancel" ? t("composer.cancelAudio") : phase === "waiting" ? t("composer.preparingMic") : label;
	return (
		<>
			{phase !== "idle" && (
				<div
					role="status"
					className="pointer-events-none absolute bottom-12 left-3 right-3 z-10 rounded-xl bg-surface px-3 py-2 text-center text-ui-12 text-ink shadow-soft"
				>
					{live && <span className="mr-2 font-mono">{audioTime(elapsed)}</span>}
					{phase === "finishing" ? "…" : hint}
					{live && " · Esc"}
				</div>
			)}
			<button
				type="button"
				title={label}
				aria-label={hint}
				aria-pressed={live}
				className={
					"flex size-8 shrink-0 touch-none select-none items-center justify-center rounded-full focus-visible:outline-2 " +
					(live ? "bg-ink text-on-ink" : "text-ink hover:bg-hover")
				}
				onContextMenu={(e) => e.preventDefault()}
				onPointerDown={(e) => {
					if (!e.isPrimary || e.button !== 0 || active.current) return;
					e.preventDefault();
					e.currentTarget.setPointerCapture(e.pointerId);
					void begin(e.pointerId);
				}}
				onPointerMove={(e) => {
					const take = active.current;
					if (take?.pointer !== e.pointerId) return;
					take.outside = outsideButton(e);
					if (take.recorder) setPhase(take.outside ? "cancel" : "recording");
				}}
				onPointerUp={(e) => {
					const take = active.current;
					if (take?.pointer !== e.pointerId) return;
					take.outside = outsideButton(e);
					void finish();
				}}
				onLostPointerCapture={(e) => {
					if (active.current?.pointer === e.pointerId) cancel();
				}}
				onPointerCancel={(e) => {
					if (active.current?.pointer === e.pointerId) cancel();
				}}
				onBlur={() => {
					if (active.current?.pointer === "keyboard") cancel();
				}}
				onKeyDown={(e) => {
					if (e.code === "Space") {
						e.preventDefault();
						if (!e.repeat) void begin("keyboard");
					}
				}}
				onKeyUp={(e) => {
					if (e.code === "Space" && active.current?.pointer === "keyboard") {
						e.preventDefault();
						void finish();
					}
				}}
			>
				<svg
					aria-hidden="true"
					width="18"
					height="18"
					viewBox="0 0 24 24"
					fill="none"
					stroke="currentColor"
					strokeWidth="1.7"
					strokeLinecap="round"
				>
					{live ? (
						<>
							{[4, 8, 12, 16, 20].map((x, i) => (
								<path key={x} strokeWidth="2" d={`M${x} ${12 - (level[i] ?? 4) / 2}v${level[i]}`} />
							))}
						</>
					) : (
						<>
							<rect x="8" y="3" width="8" height="13" rx="4" />
							<path d="M5 12a7 7 0 0 0 14 0M12 19v3" />
						</>
					)}
				</svg>
			</button>
		</>
	);
}

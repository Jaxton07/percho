import { useEffect, useRef, useState } from "react";
import { useT } from "../../i18n";
import { readAloud, reserveReading, useDictating } from "../../lib/read-aloud";
import { checkAudio, openAudioDownload } from "../../stores/audio-packs";
import { pushToast } from "../../stores/toasts";
import { ReadAloudIcon, StopIcon } from "../icons";
import { VoiceAction } from "../ui/VoiceAction";

export function ReadAloudButton({ text }: { text: string }) {
	const t = useT();
	const [playing, setPlaying] = useState(false);
	const dictating = useDictating();
	const stop = useRef<(() => void) | undefined>(undefined);
	// biome-ignore lint/correctness/useExhaustiveDependencies: a virtualized row can acquire another response
	useEffect(() => () => stop.current?.(), [text]);
	if (typeof window === "undefined" || (!window.speechSynthesis && !window.pi?.readSpeech)) return null;

	async function toggle() {
		if (playing) return stop.current?.();
		if (typeof window.pi?.readSpeech === "function") {
			const request = reserveReading();
			stop.current = request.cancel;
			const phase = await checkAudio("tts");
			if (!request.active()) return;
			request.cancel();
			if (phase !== "ready") return openAudioDownload("tts");
		}
		setPlaying(true);
		stop.current = readAloud(text, (failed) => {
			setPlaying(false);
			if (failed) pushToast("warning", "message.noVoice");
		});
	}
	return (
		<VoiceAction
			aria-label={t(playing ? "message.stopReading" : "message.readAloud")}
			aria-pressed={playing}
			disabled={dictating}
			className={`flex h-6 w-6 items-center justify-center rounded-full transition-colors enabled:hover:bg-bubble ${playing ? "text-ink" : "text-ink-faint enabled:hover:text-ink-dim"}`}
			onClick={toggle}
		>
			{playing ? <StopIcon /> : <ReadAloudIcon />}
		</VoiceAction>
	);
}

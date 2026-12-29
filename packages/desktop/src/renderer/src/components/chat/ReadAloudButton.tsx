import { useEffect, useRef, useState } from "react";
import { useT } from "../../i18n";
import { readAloud } from "../../lib/read-aloud";
import { pushToast } from "../../stores/toasts";
import { StopIcon, VolumeIcon } from "../icons";

export function ReadAloudButton({ text }: { text: string }) {
	const t = useT();
	const [playing, setPlaying] = useState(false);
	const stop = useRef<(() => void) | undefined>(undefined);
	// biome-ignore lint/correctness/useExhaustiveDependencies: a virtualized row can acquire another response
	useEffect(() => () => stop.current?.(), [text]);
	if (typeof window === "undefined" || (!window.speechSynthesis && !window.pi?.readSpeech)) return null;
	const label = t(playing ? "message.stopReading" : "message.readAloud");
	return (
		<button
			type="button"
			aria-label={label}
			title={label}
			className="flex h-6 w-6 items-center justify-center rounded-md text-ink-faint transition-colors hover:bg-border/70 hover:text-ink-2"
			onClick={() => {
				if (playing) return stop.current?.();
				setPlaying(true);
				stop.current = readAloud(text, (failed) => {
					setPlaying(false);
					if (failed) pushToast("warning", "message.noVoice");
				});
			}}
		>
			{playing ? <StopIcon /> : <VolumeIcon size={15} muted={false} />}
		</button>
	);
}

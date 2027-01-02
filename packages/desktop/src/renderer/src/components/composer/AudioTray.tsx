import { CloseIcon } from "@icons";
import type { AudioInput } from "@percho/shared";
import { useT } from "../../i18n";
import { audioTime, pausePlayback } from "../../lib/audio";

// Retried and restored messages may still carry original audio.
export function AudioTray({ audio, remove }: { audio?: AudioInput[]; remove: (i: number) => void }) {
	const t = useT();
	if (!audio?.length) return null;
	return (
		<div className="max-h-36 overflow-auto">
			{audio.map((clip, i) => (
				<div
					className="flex items-center gap-2 py-1 text-ui-12"
					key={`${clip.name}:${audio.slice(0, i).filter((a) => a.name === clip.name).length}`}
				>
					<span className="min-w-0 flex-1 truncate">
						{clip.name} · {audioTime(clip.duration)}
					</span>
					{/* biome-ignore lint/a11y/useMediaCaption: local recording preview before sending, no transcript */}
					<audio
						controls
						preload="none"
						className="h-8 w-1/2"
						onPlay={(event) => pausePlayback(event.currentTarget)}
						src={`data:${clip.mimeType};base64,${clip.data}`}
					/>
					<button
						type="button"
						aria-label={t("composer.removeAudio")}
						onClick={() => remove(i)}
						className="grid size-7 place-items-center rounded-full hover:bg-hover"
					>
						<CloseIcon size={12} />
					</button>
				</div>
			))}
		</div>
	);
}

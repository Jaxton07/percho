import { useT } from "../../../i18n";
import { AudioWaveIcon, CloseIcon, MicrophoneIcon, StopIcon } from "../../icons";
import { Tooltip } from "../../ui/Tooltip";
import type { useDictation } from "./use-dictation";

type Props = { voice: ReturnType<typeof useDictation> };
export function DictationButton({ voice }: Props) {
	const t = useT();
	const listening = voice.phase === "listening";
	const label = t(
		listening ? "dictation.finish" : voice.phase === "idle" ? "dictation.start" : "dictation.cancel",
	);
	return (
		<Tooltip label={label} align="end">
			<button
				type="button"
				aria-label={label}
				className={`flex h-8 w-8 items-center justify-center rounded-full transition-colors ${listening ? "bg-red-500 text-white hover:bg-red-600" : "text-ink-dim hover:bg-hover hover:text-ink"}`}
				onMouseDown={(event) => event.preventDefault()}
				onClick={() =>
					listening ? void voice.finish() : voice.phase === "idle" ? void voice.start() : voice.cancel()
				}
			>
				{listening ? <StopIcon /> : voice.phase === "idle" ? <MicrophoneIcon /> : <CloseIcon />}
			</button>
		</Tooltip>
	);
}

export function DictationStatus({ voice }: Props) {
	const t = useT();
	const { phase, preview, seconds, percent } = voice;
	if (phase === "idle") return null;
	return (
		<div
			className="mx-3 mb-2 flex items-center gap-2 rounded-lg bg-hover px-2.5 py-1.5 text-ui-12 text-ink-2"
			role="status"
		>
			{phase === "listening" ? (
				<>
					<div className="h-1 w-9 shrink-0 overflow-hidden rounded-full bg-border">
						<div
							ref={voice.meter}
							style={{ transform: "scaleX(0.04)" }}
							className="h-full origin-left rounded-full bg-red-500 transition-transform motion-reduce:transition-none"
						/>
					</div>
					<span className="tabular-nums text-ink-dim">
						{Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}
					</span>
					<span className="min-w-0 flex-1 truncate text-left text-ink" dir="rtl">
						<bdi>{preview || t("dictation.listening")}</bdi>
					</span>
					<button
						type="button"
						className="flex h-5 w-5 shrink-0 items-center justify-center rounded hover:bg-border"
						aria-label={t("dictation.cancel")}
						onMouseDown={(e) => e.preventDefault()}
						onClick={voice.cancel}
					>
						<CloseIcon />
					</button>
				</>
			) : (
				<>
					<AudioWaveIcon className="shrink-0" />
					<span className="flex-1">
						{phase === "installing"
							? percent === 100
								? t("dictation.unpacking")
								: t("dictation.installing", { percent })
							: t(`dictation.${phase}`)}
					</span>
					{phase === "missing" && (
						<button
							type="button"
							className="shrink-0 rounded-md bg-ink px-2 py-1 text-on-ink hover:bg-ink-2"
							onClick={() => void voice.start(true)}
						>
							{t("dictation.download")}
						</button>
					)}
				</>
			)}
		</div>
	);
}

import { AUDIO_DURATION, AUDIO_INLINE_LIMIT, type AudioInput } from "@percho/shared";
import { useEffect, useRef, useState } from "react";
import { getPi } from "../../api";
import { type Translate, useT } from "../../i18n";
import { readBase64 } from "../../lib/image-attachment";
import { type DraftAttachmentOwner, isCurrent, trackPreparation } from "../../stores/draft-attachments";
import { useDraftStore } from "../../stores/drafts";
import { pushToast } from "../../stores/toasts";
import { type NativeFileRef, resolveTransferPaths, type TransferFile } from "./transfer-files";

export function audioTime(seconds: number) {
	return `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;
}
const formats: Record<string, string> = {
	wav: "audio/wav",
	mp3: "audio/mpeg",
	m4a: "audio/mp4",
	ogg: "audio/ogg",
	webm: "audio/webm",
};
function hasVideo(data: string) {
	const video = document.createElement("video");
	video.preload = "metadata";
	return new Promise<boolean>((resolve, reject) => {
		video.onloadedmetadata = () => resolve(video.videoWidth > 0);
		video.onerror = () => reject(Error("Invalid container"));
		video.src = data;
	}).finally(() => video.removeAttribute("src"));
}
async function decode(file: File, t: Translate) {
	const mimeType = formats[file.name.split(".").pop()?.toLowerCase() ?? ""];
	if (!mimeType) throw Error(t("composer.audioInvalid"));
	const prefix = `data:${mimeType};base64,`;
	if (4 * Math.ceil(file.size / 3) + prefix.length > AUDIO_INLINE_LIMIT)
		throw Error(t("composer.audioLimit"));
	const data = await readBase64(file);
	if (
		(mimeType === "audio/webm" || mimeType === "audio/mp4" || mimeType === "audio/ogg") &&
		(await hasVideo(prefix + data))
	)
		return null;
	const { duration } = await new OfflineAudioContext(1, 1, 16000).decodeAudioData(await file.arrayBuffer());
	if (!Number.isFinite(duration) || duration <= 0) throw Error(t("composer.audioInvalid"));
	if (duration > AUDIO_DURATION) throw Error(t("composer.audioLimit"));
	return { name: file.name, mimeType, duration, data };
}
export function useAudioDrop(
	owner: DraftAttachmentOwner,
	supported: boolean,
	append: (refs: NativeFileRef[]) => void,
	error: (text: string) => void,
) {
	const t = useT();
	const [preparing, setPreparing] = useState(false);
	const batch = useRef<{ cancelled: boolean; tail: Promise<void> } | null>(null);
	function cancelPreparation() {
		if (batch.current) batch.current.cancelled = true;
		batch.current = null;
		setPreparing(false);
	}
	// biome-ignore lint/correctness/useExhaustiveDependencies: cancel a batch when its draft identity changes
	useEffect(() => {
		setPreparing(false);
		return () => {
			if (batch.current) batch.current.cancelled = true;
			batch.current = null;
		};
	}, [owner.key, owner.generation]);
	function dropAudio(files: TransferFile[]) {
		const candidates = files.filter(
			({ directory, file }) => !directory && /\.(wav|mp3|m4a|ogg|webm)$/i.test(file.name),
		);
		if (!candidates.length) return files;
		if (!supported) {
			if (candidates.some(({ file }) => !file.type.startsWith("video/")))
				pushToast("warning", "composer.audioReference");
			return files;
		}
		const work = batch.current ?? { cancelled: false, tail: Promise.resolve() };
		batch.current = work;
		setPreparing(true);
		const valid = () => !work.cancelled && isCurrent(owner);
		work.tail = work.tail
			.catch(() => {})
			.then(async () => {
				const failures: string[] = [];
				for (const entry of candidates) {
					if (!valid()) break;
					try {
						const clip = await decode(entry.file, t);
						if (!valid()) break;
						if (clip)
							useDraftStore
								.getState()
								.updateDraft(owner.key, (d) => ({ ...d, audio: [...(d.audio ?? []), clip] }));
						else append(resolveTransferPaths([entry], getPi().getPathForFile).refs);
					} catch (e) {
						failures.push(
							entry.file.name +
								" · " +
								(e instanceof Error && e.message === t("composer.audioLimit")
									? e.message
									: t("composer.audioInvalid")),
						);
					}
				}
				if (!valid()) throw Error(t("composer.targetChanged"));
				if (failures.length) {
					error(failures.join("\n"));
					throw Error(failures.join("\n"));
				}
			});
		const done = work.tail;
		const finish = () => {
			if (batch.current === work && done === work.tail) {
				setPreparing(false);
				batch.current = null;
			}
		};
		void done.then(finish, finish);
		trackPreparation(owner, done);
		return files.filter((f) => !candidates.includes(f));
	}
	return { dropAudio, preparing, cancelPreparation };
}
export function AudioTray({
	audio,
	remove,
	preparing,
	cancel,
}: {
	audio?: AudioInput[];
	remove: (i: number) => void;
	preparing: boolean;
	cancel: () => void;
}) {
	const t = useT();
	return (
		<>
			{preparing && (
				<button type="button" className="text-ui-12 text-ink-dim" onClick={cancel}>
					{t("composer.audioPreparing")}
				</button>
			)}
			{!!audio?.length && (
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
								onPlay={(event) => {
									for (const m of document.querySelectorAll<HTMLMediaElement>("audio,video"))
										if (m !== event.currentTarget && !m.paused) m.pause();
								}}
								src={`data:${clip.mimeType};base64,${clip.data}`}
							/>
							<button
								type="button"
								aria-label={t("composer.removeAudio")}
								onClick={() => remove(i)}
								className="size-7 rounded-full hover:bg-hover"
							>
								×
							</button>
						</div>
					))}
				</div>
			)}
		</>
	);
}

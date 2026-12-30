import { environmentEntityRef, mediaType } from "@percho/shared";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { getPi } from "../../../api";
import { useT } from "../../../i18n";
import { pausePlayback } from "../../../lib/audio";
import { environmentLabel } from "../../../lib/environment-label";
import { useRemoteConnectionStore } from "../../../stores/remote-connection";
import { pushToast } from "../../../stores/toasts";
import {
	AudioWaveIcon,
	CopyIcon,
	DownloadIcon,
	FolderOpenIcon,
	FullscreenIcon,
	VolumeIcon,
} from "../../icons";
import { AudioLabel } from "./AudioLabel";
import { AutomaticFrames } from "./AutomaticFrames";
import { mediaPath } from "./media-path";
import { useResource } from "./use-resource";
import { videoPreviews } from "./video-preview";
import { Waveform } from "./Waveform";
import "./media.css";

export function time(seconds: number) {
	return [Math.floor(seconds / 60), Math.floor(seconds % 60)]
		.map((n) => String(n).padStart(2, "0"))
		.join(":");
}

function RemotePath({ sessionId, target, cwd }: { sessionId: string; target: string; cwd: string | null }) {
	const t = useT();
	const records = useRemoteConnectionStore((s) => s.catalog.records);
	const label = environmentLabel(
		environmentEntityRef(sessionId).environment,
		records,
		"",
		t("remote.unavailableEnvironment"),
	);
	const path = mediaPath(target, cwd);
	const title = [label, path].join(" · ");
	return (
		<button
			type="button"
			aria-label={t("media.copy")}
			title={title}
			onClick={() => void navigator.clipboard.writeText(path).catch(() => pushToast("error", "media.failed"))}
		>
			<CopyIcon size={15} />
		</button>
	);
}
export function Player({
	asset,
	stills,
	inline = false,
	showAudioName = false,
	startTime,
	target,
	sessionId,
	cwd,
	players,
	mediaId,
}: {
	asset?: string;
	stills?: ReactNode;
	inline?: boolean;
	showAudioName?: boolean;
	startTime?: number;
	players?: Map<string, (time: number) => void>;
	mediaId?: string;
	target: string;
	sessionId: string;
	cwd: string | null;
}) {
	const t = useT();
	const {
		ticket,
		error,
		remote,
		replaced,
		start: prepare,
		save,
		fail,
	} = useResource(sessionId, target, asset);
	const name = ticket?.name ?? target.split(/[\\/]/).pop()?.replaceAll("%20", " ");
	const ref = useRef<HTMLMediaElement | null>(null);
	const [geometry, setGeometry] = useState<{ key: string; ratio: number }>();
	const [poster, setPoster] = useState<string>();
	const [fullscreen, setFullscreen] = useState(false);
	const [position, seek] = useState(0),
		[duration, length] = useState(0),
		[paused, pause] = useState(true),
		[muted, mute] = useState(false),
		[rate, speed] = useState(1);
	const url = ticket?.url;
	const playable = error ? undefined : url;
	useEffect(() => {
		if (!playable) return;
		const m = ref.current;
		const film = m?.closest(".media-film");
		const syncFullscreen = () => setFullscreen(document.fullscreenElement === film);
		if (film) document.addEventListener("fullscreenchange", syncFullscreen);
		return () => {
			document.removeEventListener("fullscreenchange", syncFullscreen);
			if (m) {
				m.pause();
			}
		};
	}, [playable]);
	const play = () => {
		const m = ref.current;
		if (!m) return;
		if (m.paused)
			void m.play().catch((e) => {
				if (e.name !== "AbortError") fail("unsupported");
			});
		else m.pause();
	};
	const pending = useRef<number | null>(null);
	const block = useRef<HTMLDivElement>(null);
	function start(run: { choose: boolean }) {
		pending.current = null;
		seek(0);
		length(0);
		pause(true);
		speed(1);
		setFullscreen(false);
		prepare(run);
	}
	const jump = useCallback(
		(time: number) => {
			const m = ref.current;
			if (!m || !Number.isFinite(m.duration) || !m.duration) {
				pending.current = time;
				if (m && remote && !m.readyState) {
					m.preload = "metadata";
					m.load();
				}
				block.current?.scrollIntoView?.({ block: "nearest" });
				return;
			}
			pending.current = null;
			if (time >= m.duration) return;
			m.scrollIntoView?.({ block: "nearest" });
			m.currentTime = time;
			void m.play().catch(() => {});
		},
		[remote],
	);
	useEffect(() => {
		if (inline || !players || !mediaId) return;
		if (replaced) {
			pending.current = null;
			return;
		}
		players.set(mediaId, jump);
		if (pending.current !== null && url && (duration || remote)) jump(pending.current);
		return () => {
			players.delete(mediaId);
		};
	}, [players, mediaId, url, duration, replaced, inline, remote, jump]);
	const fileAction = (action: "open" | "reveal") => {
		if (url)
			void getPi()
				.mediaAction({ url, action })
				.catch(() => pushToast("error", "media.failed"));
	};
	const copyPath = remote ? <RemotePath sessionId={sessionId} target={target} cwd={cwd} /> : null;
	const audio = ticket
		? ticket.mime.startsWith("audio/")
		: !!asset || mediaType(target)?.startsWith("audio/");
	if (!ticket || !url || error)
		return (
			<div
				ref={block}
				className={
					audio
						? "media-file media-compact flex min-h-[42px] flex-wrap items-center gap-2 px-2 py-1 text-ui-12"
						: "media-file flex flex-wrap items-center gap-3 rounded-xl border border-border px-3 py-3 text-ui-13"
				}
			>
				<span className="min-w-0 flex-1 truncate" title={target}>
					{remote ? t("media.remote") : ""}
					{name}
				</span>
				{ticket && <span>{t("media.size", { mb: (ticket.size / 1048576).toFixed(1) })}</span>}
				{error && <span role="status">{t(`media.${error}`)}</span>}

				{error && (
					<button type="button" onClick={() => start({ choose: false })}>
						{t("media.retry")}
					</button>
				)}
				{copyPath}
				{!asset && !remote && error && (
					<button type="button" onClick={() => start({ choose: true })}>
						{t("media.choose")}
					</button>
				)}
				{url && !asset && !remote && (
					<button type="button" onClick={() => fileAction("open")}>
						{t("media.open")}
					</button>
				)}
				{url && (
					<button type="button" onClick={save}>
						{t("media.save")}
					</button>
				)}
			</div>
		);
	const timeline = (
		<input
			type="range"
			aria-label={t("media.seek")}
			style={{ "--played": `${duration ? (position / duration) * 100 : 0}%` } as React.CSSProperties}
			min={0}
			max={duration}
			step={0.01}
			value={position}
			onChange={(e) => {
				if (ref.current) ref.current.currentTime = +e.target.value;
				seek(+e.target.value);
			}}
		/>
	);
	const soundLabel = t(muted ? "media.sound" : "media.mute");
	const fullLabel = t(fullscreen ? "media.exitFull" : "media.full");
	const toggle = (
		<button
			type="button"
			className="media-play"
			title={t(paused ? "media.play" : "media.pause")}
			aria-label={t(paused ? "media.play" : "media.pause")}
			onClick={play}
		>
			<svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="currentColor">
				<path d={paused ? "M6 3v18l15-9Z" : "M5 4h5v16H5zM14 4h5v16h-5z"} />
			</svg>
		</button>
	);
	const clock = (
		<span className="tabular-nums text-ui-12">
			{time(position)}
			<span className="media-total"> / {time(duration)}</span>
		</span>
	);
	const speeds = (
		<button
			type="button"
			title={t("media.speed")}
			onClick={() => {
				const next = rate === 2 ? 0.75 : rate === 1.5 ? 2 : rate + 0.25;
				if (ref.current) ref.current.playbackRate = next;
				speed(next);
			}}
		>
			{rate}×
		</button>
	);
	const download = (
		<button type="button" title={t("media.save")} aria-label={t("media.save")} onClick={save}>
			<DownloadIcon size={16} />
		</button>
	);
	const Element = audio ? "audio" : "video";
	const cacheKey = `${sessionId}\0${ticket.version || url}`;
	const ratio = geometry?.key === cacheKey ? geometry.ratio : videoPreviews.getRatio(cacheKey);
	function measure(media: HTMLMediaElement) {
		if (!(media instanceof HTMLVideoElement) || !media.videoWidth || !media.videoHeight) return;
		const next = media.videoWidth / media.videoHeight;
		if (geometry?.key === cacheKey && geometry.ratio === next) return;
		videoPreviews.rememberRatio(cacheKey, next);
		setGeometry({ key: cacheKey, ratio: next });
	}
	const player = (
		<Element
			ref={(m) => {
				ref.current = m;
			}}
			src={url}
			poster={audio || stills ? undefined : poster}
			playsInline
			autoPlay={inline}
			preload={remote ? "none" : "metadata"}
			muted={muted}
			aria-label={name}
			onResize={({ currentTarget }) => measure(currentTarget)}
			onLoadedMetadata={({ currentTarget }) => {
				measure(currentTarget);
				if (startTime !== undefined && !replaced && startTime < currentTarget.duration)
					currentTarget.currentTime = startTime;
			}}
			onDurationChange={(e) =>
				length(Number.isFinite(e.currentTarget.duration) ? e.currentTarget.duration : 0)
			}
			onPlay={(e) => {
				pausePlayback(e.currentTarget);
				pause(false);
			}}
			onPause={() => pause(true)}
			onTimeUpdate={(e) => seek(e.currentTarget.currentTime)}
			onError={() => fail("unsupported")}
		/>
	);
	if (audio)
		return (
			<>
				{showAudioName && (
					<div className="flex min-w-0 items-center gap-1.5 py-0.5 font-mono text-ui-12 text-ink-dim">
						<AudioWaveIcon className="shrink-0" />
						<AudioLabel label={target} truncate>
							{name ?? target}
						</AudioLabel>
					</div>
				)}
				<div className="media-audio media-compact flex min-h-[42px] items-center gap-2 px-2 py-1.5 text-ui-12">
					{player}
					{toggle}
					<Waveform
						ticket={ticket}
						position={position}
						duration={remote && ticket.size > 2 * 1024 * 1024 ? 0 : duration}
					>
						{timeline}
					</Waveform>
					<div className="shrink-0 whitespace-nowrap text-ink-dim">{clock}</div>
					{speeds}
					{copyPath}
					{download}
				</div>
			</>
		);
	return (
		<div
			className="media-stage"
			style={{ "--media-ratio": ratio } as React.CSSProperties}
			data-portrait={(ratio !== undefined && ratio < 1) || undefined}
		>
			<div className="media-film" data-playing={!paused} data-remote-idle={remote && !duration}>
				{player}
				<button className="absolute inset-0" type="button" aria-label={name} onClick={play}>
					{remote && !duration && !poster && (
						<span>
							{name} · {t("media.size", { mb: (ticket.size / 1048576).toFixed(1) })}
						</span>
					)}
				</button>
				<div className="media-actions absolute top-2 right-2 flex gap-1 rounded-lg bg-black/60">
					{copyPath}
					{!asset && !remote && (
						<button
							type="button"
							title={t("media.reveal")}
							aria-label={t("media.reveal")}
							onClick={() => fileAction("reveal")}
						>
							<FolderOpenIcon size={16} />
						</button>
					)}
					{download}
				</div>
				<div className="media-controls">
					{timeline}
					<div className="flex items-center gap-2">
						{toggle}
						{clock}
						<button
							className="ml-auto"
							type="button"
							title={soundLabel}
							aria-label={soundLabel}
							onClick={() => mute(!muted)}
						>
							<VolumeIcon muted={muted} />
						</button>
						{speeds}
						<button
							type="button"
							title={fullLabel}
							aria-label={fullLabel}
							onClick={(e) =>
								document.fullscreenElement
									? document.exitFullscreen()
									: e.currentTarget.closest(".media-film")?.requestFullscreen()
							}
						>
							<FullscreenIcon active={fullscreen} />
						</button>
					</div>
				</div>
			</div>
			{!inline &&
				(stills && !replaced ? (
					stills
				) : remote && ticket.size > 4 * 1024 * 1024 ? null : (
					<AutomaticFrames
						cacheKey={cacheKey}
						cacheOnly={remote && !duration}
						onPoster={setPoster}
						key={url}
						url={url}
						format={time}
						jump={jump}
					/>
				))}
		</div>
	);
}

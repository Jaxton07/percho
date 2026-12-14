import { environmentEntityRef } from "@percho/shared";
import { useEffect, useRef, useState } from "react";
import { getPi } from "../../../api";
import { useT } from "../../../i18n";
import { remoteFilePath } from "../../../lib/remote-file-path";
import { DownloadIcon } from "../../icons";
import { useResource } from "./use-resource";
import { Waveform } from "./Waveform";
import "./media.css";

export function time(seconds: number) {
	return [Math.floor(seconds / 60), Math.floor(seconds % 60)]
		.map((n) => String(n).padStart(2, "0"))
		.join(":");
}
let playing: HTMLMediaElement | null = null;
export function Player({
	target,
	sessionId,
	cwd,
	players,
	video,
}: {
	players: Map<string, (time: number) => void>;
	video: string;
	target: string;
	sessionId: string;
	cwd: string | null;
}) {
	const t = useT();
	const { ticket, error, remote, loading, start, save, fail } = useResource(sessionId, target);
	const name = ticket?.name ?? target.split(/[\\/]/).pop()?.replaceAll("%20", " ");
	const ref = useRef<HTMLMediaElement | null>(null);
	const [position, seek] = useState(0),
		[duration, length] = useState(0),
		[paused, pause] = useState(true),
		[muted, mute] = useState(false),
		[rate, speed] = useState(1);
	const url = ticket?.ready ? ticket.url : undefined;
	useEffect(() => {
		if (!url) return;
		const m = ref.current;
		return () => {
			if (m) {
				m.pause();
				if (playing === m) playing = null;
			}
		};
	}, [url]);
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
	useEffect(() => {
		function jump(time: number) {
			const m = ref.current;
			if (!m || !Number.isFinite(m.duration) || !m.duration) {
				pending.current = time;
				block.current?.scrollIntoView?.({ block: "nearest" });
				return;
			}
			pending.current = null;
			if (time >= m.duration) return;
			m.scrollIntoView?.({ block: "nearest" });
			m.currentTime = time;
			void m.play().catch(() => {});
		}
		players.set(video, jump);
		if (pending.current !== null && url && duration) jump(pending.current);
		return () => {
			players.delete(video);
		};
	}, [players, video, url, duration]);
	const fileAction = (action: "open" | "reveal") => {
		if (url)
			void getPi()
				.mediaAction({ url, action })
				.catch(() => fail("failed"));
	};
	if (!ticket || !url || error)
		return (
			<div
				ref={block}
				className="media-file flex flex-wrap items-center gap-3 rounded-xl border border-border px-3 py-3 text-ui-13"
			>
				<span className="min-w-0 flex-1 truncate" title={target}>
					{remote ? t("media.remote") : ""}
					{name}
				</span>
				{ticket && <span>{t("media.size", { mb: (ticket.size / 1048576).toFixed(1) })}</span>}
				{error && <span role="status">{t(`media.${error}`)}</span>}
				{loading && ticket && <progress max={ticket.size} value={ticket.received} />}
				{(error || remote) && (
					<button type="button" onClick={() => start({ choose: false, load: remote && !loading })}>
						{t(loading ? "media.cancel" : error ? "media.retry" : "media.load")}
					</button>
				)}
				{remote ? (
					<button
						type="button"
						onClick={() =>
							void navigator.clipboard
								.writeText(
									remoteFilePath(
										target.replaceAll("%20", " "),
										cwd ? environmentEntityRef(cwd).id : "/",
										true,
									),
								)
								.catch(() => fail("failed"))
						}
					>
						{t("media.copy")}
					</button>
				) : (
					error && (
						<button type="button" onClick={() => start({ choose: true, load: false })}>
							{t("media.choose")}
						</button>
					)
				)}
				{url && !remote && (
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
	const toggle = (
		<button
			type="button"
			className="media-play"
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
			{time(position)} / {time(duration)}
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
		<button type="button" title={t("media.save")} onClick={save}>
			<DownloadIcon size={16} />
		</button>
	);
	const audio = ticket.mime.startsWith("audio/");
	const Element = audio ? "audio" : "video";
	const player = (
		<Element
			ref={(m) => {
				ref.current = m;
			}}
			src={url}
			playsInline
			preload="metadata"
			muted={muted}
			aria-label={name}
			onDurationChange={(e) =>
				length(Number.isFinite(e.currentTarget.duration) ? e.currentTarget.duration : 0)
			}
			onPlay={(e) => {
				if (playing !== e.currentTarget) playing?.pause();
				playing = e.currentTarget;
				pause(false);
			}}
			onPause={() => pause(true)}
			onTimeUpdate={(e) => seek(e.currentTarget.currentTime)}
			onError={() => fail("unsupported")}
		/>
	);
	if (audio)
		return (
			<div className="media-audio flex items-center gap-3 border border-border rounded-xl px-3 py-2.5 text-ui-13">
				{player}
				{toggle}
				<div className="min-w-0 max-w-40">
					<div className="truncate font-medium" title={name}>
						{name}
					</div>
					<div className="text-ink-dim">{clock}</div>
				</div>
				<Waveform ticket={ticket} position={position} duration={duration}>
					{timeline}
				</Waveform>
				{speeds}
				{download}
			</div>
		);
	return (
		<div className="media-film" data-playing={!paused}>
			{player}
			<button className="absolute inset-0" type="button" aria-label={name} onClick={play} />
			<div className="media-actions absolute top-2 right-2 flex gap-1 rounded-lg bg-black/60">
				{!remote && (
					<button type="button" onClick={() => fileAction("reveal")}>
						{t("media.reveal")}
					</button>
				)}
				{download}
			</div>
			<div className="media-controls">
				{timeline}
				<div className="flex items-center gap-2">
					{toggle}
					{clock}
					<button className="ml-auto" type="button" onClick={() => mute(!muted)}>
						{t(muted ? "media.sound" : "media.mute")}
					</button>
					{speeds}
					<button
						type="button"
						onClick={(e) =>
							document.fullscreenElement
								? document.exitFullscreen()
								: e.currentTarget.closest(".media-film")?.requestFullscreen()
						}
					>
						{t("media.full")}
					</button>
				</div>
			</div>
		</div>
	);
}

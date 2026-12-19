import { type DesktopPetProps, useT } from "@percho/plugin-api";
import { memo } from "react";
import cheerUrl from "./assets/cheer.webp";
import closedUrl from "./assets/closed.webp";
import curlUrl from "./assets/curl.webp";
import halfUrl from "./assets/half.webp";
import handUrl from "./assets/hand.webp";
import idleUrl from "./assets/idle.webp";
import liftUrl from "./assets/lift.webp";
import loveUrl from "./assets/love.webp";
import musicUrl from "./assets/music.webp";
import palmUrl from "./assets/palm.webp";
import patUrl from "./assets/pat.webp";
import playUrl from "./assets/play.webp";
import readUrl from "./assets/read.webp";
import sadUrl from "./assets/sad.webp";
import sleepUrl from "./assets/sleep.webp";
import snackUrl from "./assets/snack.webp";
import stretchUrl from "./assets/stretch.webp";
import tailUrl from "./assets/tail.webp";
import teaUrl from "./assets/tea.webp";
import thinkUrl from "./assets/think.webp";
import typeUrl from "./assets/type.webp";
import waveUrl from "./assets/wave.webp";
import yawnUrl from "./assets/yawn.webp";
import { bubbles, useBlink, useCompanion } from "./behavior";
import { css } from "./style";

const layers = {
	idle: idleUrl,
	type: typeUrl,
	tea: teaUrl,
	wave: waveUrl,
	cheer: cheerUrl,
	lift: liftUrl,
	snack: snackUrl,
	think: thinkUrl,
	sleep: sleepUrl,
	read: readUrl,
	pat: patUrl,
	yawn: yawnUrl,
	sad: sadUrl,
	play: playUrl,
	music: musicUrl,
	stretch: stretchUrl,
	love: loveUrl,
	hand: handUrl,
	palm: palmUrl,
	curl: curlUrl,
	tail: tailUrl,
	half: halfUrl,
	closed: closedUrl,
};
type Layer = keyof typeof layers;
const keys = Object.keys(layers) as Layer[];
const symbols = {
	pat: "♥",
	love: "♥",
	sleep: "z",
	music: "♪",
	tea: "∿",
	snack: "✦",
	cheer: "✦",
	stretch: "✦",
	splash: "",
	type: "",
	think: "",
	sad: "",
	wave: "✦",
};

export const Pet = memo(function Pet(props: DesktopPetProps) {
	const t = useT();
	const { pose, still, round, hint, task } = useCompanion(props);
	const body = pose === "land" || pose === "splash" || pose === "doze" ? "idle" : pose;
	const blink = useBlink(!still && (pose === "idle" || pose === "type" || pose === "read"));
	const seated = body !== "lift" && body !== "sleep" && body !== "stretch";
	const pointer = pose === "idle" && !still ? props.cursor : undefined;
	const angle = still
		? 0
		: props.dragging
			? Math.max(-13, Math.min(13, -props.velocityX * 0.8))
			: pointer
				? (pointer.x - 0.45) * 6
				: 0;
	const bubble = pose === "play" ? bubbles[round] : undefined;
	const popped = !still && round > 0 ? bubbles[round - 1] : undefined;
	const symbol = symbols[pose as keyof typeof symbols];
	const active: Partial<Record<Layer, boolean>> = {
		[body]: true,
		tail: seated,
		curl: seated,
		hand: body === "type",
		palm: body === "wave",
		closed: blink === "closed" || pose === "doze",
		half: blink === "half",
	};
	return (
		<div
			className="whale"
			data-pose={pose}
			data-task={task}
			data-still={still || undefined}
			role="img"
			aria-label={t("whalePet.name") + (hint ? ` · ${hint}` : "")}
		>
			<style>{css}</style>
			<div className="lean" style={{ transform: `rotate(${angle}deg)` }}>
				<div className="motion">
					<div className="breath">
						{keys.map((layer) => (
							<img
								key={layer}
								className={layer}
								src={layers[layer]}
								alt=""
								draggable={false}
								hidden={!active[layer]}
							/>
						))}
					</div>
				</div>
			</div>
			{!still && symbol !== undefined && (
				<span className="particles" key={pose + props.clickCount} aria-hidden="true">
					<i>{symbol}</i>
					<i>{symbol}</i>
					<i>{symbol}</i>
				</span>
			)}
			{popped && (
				<span
					className="burst"
					key={`burst-${round}`}
					aria-hidden="true"
					style={{ left: `${popped.x * 100}%`, top: `${popped.y * 100}%` }}
				/>
			)}
			{bubble && (
				<span
					className="target"
					key={round}
					style={{ left: `${bubble.x * 100}%`, top: `${bubble.y * 100}%` }}
				>
					{round + 1}
				</span>
			)}
			{hint && <span className="note">{hint}</span>}
		</div>
	);
});

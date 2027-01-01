import { type DesktopPetProps, useT } from "@percho/plugin-api";
import { memo } from "react";
import angry from "./assets/angry.webp";
import blink from "./assets/blink.webp";
import foot from "./assets/foot.webp";
import game from "./assets/game.webp";
import headset from "./assets/headset.webp";
import idle from "./assets/idle.webp";
import kick from "./assets/kick.webp";
import left from "./assets/left.webp";
import lift from "./assets/lift.webp";
import lock from "./assets/lock.webp";
import nap from "./assets/nap.webp";
import pilot from "./assets/pilot.webp";
import pout from "./assets/pout.webp";
import right from "./assets/right.webp";
import salute from "./assets/salute.webp";
import shy from "./assets/shy.webp";
import stretch from "./assets/stretch.webp";
import think from "./assets/think.webp";
import train from "./assets/train.webp";
import victory from "./assets/victory.webp";
import wait from "./assets/wait.webp";
import yawn from "./assets/yawn.webp";
import { useBlink, usePilot } from "./behavior";
import { css } from "./style";

const images = {
	idle,
	salute,
	victory,
	think,
	pilot,
	wait,
	angry,
	lift,
	shy,
	pout,
	game,
	yawn,
	nap,
	stretch,
	train,
	headset,
	blink,
	lock,
	foot,
	left,
	right,
	kick,
};
const layers = Object.keys(images) as (keyof typeof images)[];

export const Pet = memo(function Pet(props: DesktopPetProps) {
	const t = useT();
	const { pose, still, track, hits, target, missed, hint } = usePilot(props);
	const body = pose === "sync" ? "pilot" : pose === "land" ? "idle" : pose;
	const closed = useBlink(pose === "idle" && !still);
	const active: Partial<Record<keyof typeof images, boolean>> = {
		[body]: true,
		blink: closed,
		lock: body === "idle",
		foot: body === "wait",
		kick: body === "lift",
		left: body === "pilot",
		right: body === "pilot",
	};
	const angle = still
		? 0
		: props.dragging
			? Math.max(-14, Math.min(14, -props.velocityX * 0.7))
			: pose === "idle" && props.cursor
				? (props.cursor.x - 0.5) * 7
				: 0;
	return (
		<div
			className="asuka"
			data-pose={pose}
			data-still={still || undefined}
			role="img"
			aria-label={t("asukaPet.name") + (hint ? ` · ${hint}` : "")}
		>
			<style>{css}</style>
			<div className="tilt" style={{ transform: `rotate(${angle}deg)` }}>
				<div className="motion">
					<div className="breath">
						{layers.map((layer) => (
							<img
								key={layer}
								className={layer}
								src={images[layer]}
								hidden={!active[layer]}
								alt=""
								draggable={false}
							/>
						))}
					</div>
				</div>
			</div>
			{hint && <div className="callout">{hint}</div>}
			{pose === "sync" && (
				<>
					{target ? (
						<div className="target" style={{ left: `${target.x * 100}%`, top: `${target.y * 100}%` }}>
							{hits + 1}
						</div>
					) : (
						<div ref={track} className="track" data-miss={missed || undefined}>
							<b style={{ width: `${42 - hits * 6}%` }} />
							<i style={{ animationDuration: `${1450 - hits * 175}ms` }} />
						</div>
					)}
					<div className="score" key={props.clickCount} data-miss={missed || undefined}>
						{missed ? "×" : `${Math.round((hits * 100) / 3)}%`}
					</div>
				</>
			)}
			{!still && pose === "pilot" && (
				<div className="telemetry">
					<i />
					<i />
					<i />
					<i />
				</div>
			)}
			{!still && pose === "nap" && <div className="zzz">z</div>}
			{!still && pose === "victory" && <div className="spark">✦</div>}
			{!still && pose === "pout" && (
				<div className="anger" key={props.clickCount}>
					💢
				</div>
			)}
		</div>
	);
});

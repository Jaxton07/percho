import { type DesktopPetProps, usePluginState, useT } from "@percho/plugin-api";
import { useCallback, useEffect, useRef, useState } from "react";

const missions = {
	idle: "idle",
	thinking: "think",
	typing: "pilot",
	waiting: "wait",
	retrying: "headset",
	done: "victory",
	error: "angry",
} as const;

const breaks = [
	["idle", 18000],
	["game", 11000],
	["idle", 25000],
	["train", 4000],
	["idle", 34000],
	["yawn", 2200],
	["nap", 65000],
	["stretch", 1900],
] as const;

const duration = {
	salute: 2100,
	shy: 1750,
	pout: 1900,
	land: 550,
	headset: 4800,
	train: 4500,
	pilot: 6200,
	game: 14500,
	nap: 0,
	stretch: 1800,
	sync: 30000,
	victory: 2100,
};
type Action = keyof typeof duration;
type Reaction = { name: Action; hits: number; missed: boolean };
type Pose = (typeof missions)[keyof typeof missions] | (typeof breaks)[number][0] | Action | "lift";
const start = (name: Action): Reaction => ({ name, hits: 0, missed: false });

function useBreak(enabled: boolean, hover: boolean) {
	const [step, setStep] = useState<(typeof breaks)[number]>(breaks[0]);
	const paused = hover && step[0] === "idle";
	useEffect(() => {
		if (!enabled) {
			setStep(breaks[0]);
			return;
		}
		if (paused) return;
		const timer = setTimeout(() => setStep(breaks[breaks.indexOf(step) + 1] ?? breaks[0]), step[1]);
		return () => clearTimeout(timer);
	}, [enabled, paused, step]);
	return enabled ? step[0] : "idle";
}

export function useBlink(enabled: boolean) {
	const [closed, setClosed] = useState(false);
	useEffect(() => {
		if (!enabled) {
			setClosed(false);
			return;
		}
		const timer = setTimeout(() => setClosed(!closed), closed ? 125 : 2200 + Math.random() * 3100);
		return () => clearTimeout(timer);
	}, [closed, enabled]);
	return enabled && closed;
}

// Score the marker as displayed, independent of desktop zoom and animation speed.
function inZone(track: HTMLDivElement | null) {
	const marker = track?.querySelector("i")?.getBoundingClientRect();
	const zone = track?.querySelector("b")?.getBoundingClientRect();
	if (!marker || !zone?.width) return false;
	const x = marker.left + marker.width / 2;
	return x >= zone.left && x <= zone.right;
}
const targets = [
	{ x: 0.37, y: 0.6 },
	{ x: 0.64, y: 0.3 },
	{ x: 0.46, y: 0.44 },
];

export function usePilot({
	activity,
	working,
	clickCount,
	lastClick,
	dragging,
	cursor,
	setMenu,
	reducedMotion,
}: DesktopPetProps) {
	const t = useT();
	const [quiet, setQuiet] = usePluginState("quiet", false);
	const still = quiet || reducedMotion;
	const task = activity ?? (working ? "typing" : "idle");
	const [reaction, setReaction] = useState<Reaction | null>(() =>
		!still && task === "idle" ? start("salute") : null,
	);
	const act = useCallback((name: Action) => setReaction(start(name)), []);
	const prev = useRef({ clickCount, dragging, task });
	const track = useRef<HTMLDivElement | null>(null);
	const auto = useBreak(!reaction && !dragging && task === "idle" && !still, !!cursor);
	const pose: Pose = dragging ? "lift" : (reaction?.name ?? (task === "idle" ? auto : missions[task]));
	const sleeping = pose === "nap" || pose === "yawn";
	const hits = reaction?.hits ?? 0;
	const target = pose === "sync" && still ? targets[hits] : undefined;
	useEffect(() => {
		if (!reaction || !duration[reaction.name]) return;
		const timer = setTimeout(() => setReaction(null), duration[reaction.name]);
		return () => clearTimeout(timer);
	}, [reaction]);
	useEffect(() => {
		const before = prev.current;
		prev.current = { task, clickCount, dragging };
		if (dragging || (task !== before.task && task !== "idle")) {
			setReaction(null);
			return;
		}
		if (before.dragging) {
			act("land");
			return;
		}
		if (before.clickCount === clickCount) return;
		if (pose === "sync") {
			const hit = target
				? !!lastClick && Math.hypot((lastClick.x - target.x) * 104, (lastClick.y - target.y) * 128) < 16
				: inZone(track.current);
			if (hit && hits === targets.length - 1) setReaction({ ...start("victory"), hits: targets.length });
			else setReaction({ name: "sync", hits: hits + Number(hit), missed: !hit });
			return;
		}
		if (sleeping) act("stretch");
		else if (pose === "shy" || pose === "pout" || pose === "headset") act("pout");
		else if (lastClick && lastClick.y < 0.21 && Math.abs(lastClick.x - 0.45) > 0.145) act("headset");
		else if (lastClick && lastClick.y < 0.49) act("shy");
		else act("salute");
	}, [dragging, clickCount, lastClick, task, pose, hits, target, sleeping, act]);

	// One back-and-forth stroke across the bangs; passing over the window is harmless.
	const swipe = useRef<{ x: number; turn: number; at: number } | null>(null);
	useEffect(() => {
		if (!cursor || cursor.y > 0.32 || dragging || reaction || still || sleeping) {
			swipe.current = null;
			return;
		}
		const now = Date.now(),
			s = swipe.current;
		if (!s || now - s.at > 800) {
			swipe.current = { x: cursor.x, turn: 0, at: now };
			return;
		}
		const dx = cursor.x - s.x;
		if (!s.turn && Math.abs(dx) > 0.18) {
			s.turn = Math.sign(dx);
			s.x = cursor.x;
		} else if (dx * s.turn < -0.16) act("shy");
	}, [cursor, dragging, reaction, still, sleeping, act]);

	useEffect(() => {
		if (!setMenu) return;
		const item = (key: string, run: () => void) => ({ label: t(`asukaPet.${key}`), run });
		const choose = (name: Action) => item(name, () => act(name));
		setMenu([
			pose === "sync" ? item("stop", () => setReaction(null)) : choose("sync"),
			choose("pilot"),
			choose("train"),
			choose("headset"),
			choose("game"),
			choose("salute"),
			sleeping ? item("wake", () => act("stretch")) : choose("nap"),
			item(quiet ? "resume" : "quiet", () => {
				setReaction(null);
				setQuiet(!quiet);
			}),
		]);
		return () => setMenu([]);
	}, [pose, sleeping, quiet, t, setMenu, setQuiet, act]);

	function message() {
		if (dragging) return null;
		if (pose === "sync") return target ? "target" : "timing";
		if (hits === targets.length) return "perfect";
		if (task === "waiting" || task === "retrying" || task === "error" || task === "done") return task;
		if (pose === "headset") return "online";
		return pose === "pout" || pose === "shy" ? pose : null;
	}
	const hint = message();
	return {
		pose,
		still,
		track,
		hits,
		target,
		missed: reaction?.missed,
		hint: hint ? t(`asukaPet.${hint}`) : null,
	};
}

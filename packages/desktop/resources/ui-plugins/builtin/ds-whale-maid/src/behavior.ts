import { type DesktopPetProps, usePluginState, useT } from "@percho/plugin-api";
import { useCallback, useEffect, useRef, useState } from "react";

type Activity = NonNullable<DesktopPetProps["activity"]>;
type Point = NonNullable<DesktopPetProps["cursor"]>;

const workPose = {
	idle: "idle",
	thinking: "think",
	typing: "type",
	waiting: "think",
	retrying: "sad",
	done: "cheer",
	error: "sad",
} as const;

const routine = [
	["idle", 22000],
	["read", 9500],
	["idle", 26000],
	["tea", 4100],
	["idle", 29000],
	["yawn", 2300],
	["doze", 6000],
	["sleep", 62000],
	["stretch", 1900],
] as const;

const durations = {
	wave: 1750,
	pat: 1700,
	love: 2000,
	splash: 1450,
	land: 550,
	snack: 3650,
	tea: 4200,
	read: 12000,
	cheer: 1800,
	stretch: 1600,
	play: 20000,
	sleep: 0,
	music: 0,
};
type Action = keyof typeof durations;
export type Pose = Action | (typeof routine)[number][0] | (typeof workPose)[Activity] | "lift";

export const bubbles = [
	{ x: 0.38, y: 0.71 },
	{ x: 0.65, y: 0.29 },
	{ x: 0.25, y: 0.54 },
];

function useRoutine(enabled: boolean, hovered: boolean) {
	const [step, setStep] = useState<(typeof routine)[number]>(routine[0]);
	const [pose, delay] = step;
	const pause = hovered && pose === "idle";
	useEffect(() => {
		if (!enabled) {
			setStep(routine[0]);
			return;
		}
		if (pause) return;
		const timeout = setTimeout(() => setStep(routine[routine.indexOf(step) + 1] ?? routine[0]), delay);
		return () => clearTimeout(timeout);
	}, [enabled, step, delay, pause]);
	return enabled ? pose : "idle";
}

export function useBlink(enabled: boolean) {
	const [eye, setEye] = useState<"half" | "closed" | null>(null);
	useEffect(() => {
		if (!enabled) {
			setEye(null);
			return;
		}
		let timer: ReturnType<typeof setTimeout>;
		const lids = [
			["half", 45],
			["closed", 85],
			["half", 60],
		] as const;
		function tick(frame: number) {
			const [lid, delay] = lids[frame] ?? [null, 2800 + Math.random() * 3600];
			setEye(lid);
			timer = setTimeout(() => tick(lid ? frame + 1 : 0), delay);
		}
		timer = setTimeout(() => tick(0), 1800 + Math.random() * 2300);
		return () => clearTimeout(timer);
	}, [enabled]);
	return enabled ? eye : null;
}

function useStroke(cursor: Point | undefined, pet: () => void) {
	const trace = useRef<{
		x: number;
		at: number;
		distance: number;
		direction: number;
		turned: boolean;
	} | null>(null);
	useEffect(() => {
		if (!cursor || cursor.y > 0.35) {
			trace.current = null;
			return;
		}
		const now = Date.now();
		const prev = trace.current;
		if (!prev || now - prev.at > 450) {
			trace.current = { x: cursor.x, at: now, distance: 0, direction: 0, turned: false };
			return;
		}
		const dx = cursor.x - prev.x;
		if (Math.abs(dx) < 0.02) return;
		const distance = prev.distance + Math.abs(dx);
		const turned = prev.turned || prev.direction * dx < 0;
		trace.current = { x: cursor.x, at: now, distance, direction: Math.sign(dx), turned };
		if (turned && distance > 0.36) {
			trace.current = null;
			pet();
		}
	}, [cursor, pet]);
}

export function useCompanion({
	activity,
	working,
	dragging,
	clickCount,
	lastClick,
	cursor,
	setMenu,
	reducedMotion,
}: DesktopPetProps) {
	const t = useT();
	const [quiet, setQuiet] = usePluginState("quiet", false);
	const still = quiet || reducedMotion;
	const task = activity ?? (working ? "typing" : "idle");
	const [action, setAction] = useState<{ name: Action; round: number } | null>(null);
	const act = useCallback((name: Action) => setAction({ name, round: 0 }), []);
	const last = useRef({ clickCount, dragging, task });
	const auto = useRoutine(!still && task === "idle" && !action && !dragging, !!cursor);
	const pose: Pose = dragging ? "lift" : (action?.name ?? (task === "idle" ? auto : workPose[task]));
	const [welcome, setWelcome] = useState(!still && task === "idle");
	useEffect(() => {
		if (!welcome) return;
		if (task !== "idle" || action || dragging || still) {
			setWelcome(false);
			return;
		}
		const timeout = setTimeout(() => setWelcome(false), 2800);
		return () => clearTimeout(timeout);
	}, [welcome, task, action, dragging, still]);
	useEffect(() => {
		if (!action || !durations[action.name]) return;
		const timeout = setTimeout(() => setAction(null), durations[action.name]);
		return () => clearTimeout(timeout);
	}, [action]);

	useEffect(() => {
		const prev = last.current;
		last.current = { clickCount, dragging, task };
		if (dragging) {
			setAction(null);
			return;
		}
		if (prev.dragging) {
			act("land");
			return;
		}
		if (task !== prev.task && task !== "idle") setAction(null);
		if (clickCount === prev.clickCount) return;
		if (action?.name === "play" && lastClick) {
			const target = bubbles[action.round];
			if (target && Math.hypot((lastClick.x - target.x) * 110, (lastClick.y - target.y) * 128) < 16) {
				if (action.round === bubbles.length - 1) act("cheer");
				else setAction({ name: "play", round: action.round + 1 });
			}
			return;
		}
		if (pose === "sleep" || pose === "doze" || pose === "yawn") act("stretch");
		else if (lastClick && lastClick.x > 0.73 && lastClick.y > 0.55) act(still ? "wave" : "splash");
		else if (lastClick && lastClick.y < 0.36) act(action?.name === "pat" ? "love" : "pat");
		else act(action?.name === "wave" || (lastClick && lastClick.y < 0.53) ? "love" : "wave");
	}, [clickCount, lastClick, dragging, task, action, pose, act, still]);
	useStroke(!still && !dragging && !action ? cursor : undefined, () => act("pat"));

	useEffect(() => {
		if (!setMenu) return;
		const option = (key: string, run: () => void) => ({ label: t(`whalePet.${key}`), run });
		const choose = (name: Action) => option(name, () => act(name));
		setMenu([
			choose("snack"),
			choose("tea"),
			choose("read"),
			choose("wave"),
			pose === "play" ? option("stop", () => setAction(null)) : choose("play"),
			pose === "music" ? option("unmute", () => setAction(null)) : choose("music"),
			pose === "sleep" ? option("wake", () => act("stretch")) : choose("sleep"),
			option(quiet ? "resume" : "quiet", () => {
				setAction(null);
				setQuiet(!quiet);
			}),
		]);
		return () => setMenu([]);
	}, [pose, quiet, setMenu, setQuiet, t, act]);
	const current = welcome && !action && !dragging && !still && task === "idle" ? "wave" : pose;
	const hint =
		task === "waiting" || task === "retrying" || task === "done" || task === "error"
			? task
			: current === "play"
				? "game"
				: welcome && current === "wave"
					? "hint"
					: null;
	return {
		pose: current,
		still,
		round: action?.name === "cheer" ? bubbles.length : (action?.round ?? 0),
		hint: !dragging && hint ? t(`whalePet.${hint}`) : null,
		task,
	};
}

type Pose = readonly [number, number, number, number];
type Keyframe = readonly [number, ...Pose];
type Clip = { keys: readonly [Keyframe, ...Keyframe[]]; blinks: readonly number[] };

const RESTING_POSE: Pose = [0.32, 0.18, -0.18, 1];

// Independent capsule geometry; sphere projection informed by
// https://github.com/ThePeeps191/grok-bot-characters.
const clips: Record<"focus" | "curious", Clip> = {
	focus: {
		keys: [
			[0, ...RESTING_POSE],
			[0.18, -0.28, -0.13, 0.02, 0.97],
			[0.72, -0.28, -0.13, 0.02, 0.97],
			[0.85, -0.04, -0.13, 0, 0.97],
			[1.32, -0.04, -0.13, 0, 0.97],
			[1.45, 0.24, -0.13, -0.02, 0.97],
			[1.98, 0.24, -0.13, -0.02, 0.97],
			[2.13, -0.25, -0.23, 0.02, 0.97],
			[2.65, -0.25, -0.23, 0.02, 0.97],
			[2.81, -0.16, 0.28, 0.08, 1.03],
			[2.97, -0.14, 0.23, 0.06, 1],
			[4.1, -0.14, 0.23, 0.06, 1],
			[4.26, ...RESTING_POSE],
			[4.65, ...RESTING_POSE],
			[4.8, 0, -0.12, 0, 0.97],
			[4.96, 0, 0.04, 0, 1],
			[5.12, ...RESTING_POSE],
			[6.1, ...RESTING_POSE],
		],
		blinks: [1.98, 4.17, 5.53],
	},
	curious: {
		keys: [
			[0, ...RESTING_POSE],
			[0.4, ...RESTING_POSE],
			[0.53, 0, -0.06, 0.02, 0.97],
			[0.7, 0.3, 0.29, -0.14, 1.1],
			[0.9, 0.26, 0.24, -0.1, 1.06],
			[1.56, 0.26, 0.24, -0.1, 1.06],
			[1.75, 0.34, 0.27, -0.22, 1.08],
			[1.96, 0.31, 0.25, -0.18, 1.05],
			[2.8, 0.31, 0.25, -0.18, 1.05],
			[2.96, 0.46, 0.1, -0.07, 1],
			[3.1, 0.42, 0.1, -0.05, 1],
			[3.55, 0.42, 0.1, -0.05, 1],
			[3.7, -0.3, 0.15, 0.08, 1.05],
			[3.86, -0.25, 0.12, 0.06, 1],
			[4.58, -0.25, 0.12, 0.06, 1],
			[4.74, ...RESTING_POSE],
			[5.3, ...RESTING_POSE],
			[5.45, 0, -0.1, 0, 0.98],
			[5.62, 0, 0.06, 0, 1.04],
			[5.82, ...RESTING_POSE],
			[7.2, ...RESTING_POSE],
		],
		blinks: [0.45, 2.87, 4.68, 6.25, 6.5],
	},
};

const outline: [number, number][] = [];
const radius = 0.09;
const halfLine = 0.135;
for (let i = 0; i <= 16; i++) {
	const angle = Math.PI + (i * Math.PI) / 16;
	outline.push([radius * Math.cos(angle), -halfLine + radius * Math.sin(angle)]);
}
for (let i = 1; i <= 8; i++) outline.push([radius, -halfLine + (2 * halfLine * i) / 8]);
for (let i = 1; i <= 16; i++) {
	const angle = (i * Math.PI) / 16;
	outline.push([radius * Math.cos(angle), halfLine + radius * Math.sin(angle)]);
}
for (let i = 1; i < 8; i++) outline.push([-radius, halfLine - (2 * halfLine * i) / 8]);

/** Project the whole capsule onto a sphere, then apply a mild perspective. */
function eyePath(side: number, open: number, [yaw, pitch, roll]: Pose): string {
	const cy = Math.cos(yaw),
		sy = Math.sin(yaw),
		cp = Math.cos(pitch),
		sp = Math.sin(pitch);
	const cr = Math.cos(roll),
		sr = Math.sin(roll);
	return `${outline
		.map(([u, v], i) => {
			const x = side * 0.245 + u,
				y = -0.09 + v * open,
				z = Math.sqrt(1 - x * x - y * y);
			const px = x * cy + z * sy,
				pz = z * cy - x * sy;
			const py = y * cp - pz * sp,
				depth = y * sp + pz * cp;
			const scale = Math.sqrt(24) / (5 - depth);
			return `${i ? "L" : "M"}${((px * cr - py * sr) * scale).toFixed(5)} ${((px * sr + py * cr) * scale).toFixed(5)}`;
		})
		.join(" ")} Z`;
}

function eyes(pose: Pose, open: number): readonly [string, string] {
	return [eyePath(-1, open, pose), eyePath(1, open, pose)];
}

export const RESTING_EYES = eyes(RESTING_POSE, 1);

function sample(clip: Clip, at: number): readonly [string, string] {
	const index = clip.keys.findIndex(([time]) => time > at);
	if (index === -1) return RESTING_EYES;
	const [start, ...a] = clip.keys[index - 1] as Keyframe;
	const [end, ...b] = clip.keys[index] as Keyframe;
	const p = (at - start) / (end - start),
		ease = p * p * (3 - 2 * p);
	const pose: Pose = [
		a[0] + (b[0] - a[0]) * ease,
		a[1] + (b[1] - a[1]) * ease,
		a[2] + (b[2] - a[2]) * ease,
		a[3] + (b[3] - a[3]) * ease,
	];
	let open = 1;
	for (const blink of clip.blinks) {
		const t = at - blink;
		if (t >= 0 && t < 0.055) open = 1 - 0.94 * (1 - (1 - t / 0.055) ** 2);
		else if (t >= 0.055 && t < 0.08) open = 0.06;
		else if (t >= 0.08 && t < 0.185) open = 0.06 + 0.94 * (1 - (1 - (t - 0.08) / 0.105) ** 2);
	}
	return eyes(pose, open * pose[3]);
}

/** Only the current segment is retained. All segments meet at the same resting pose. */
export function createSubagentMotion(random: () => number = Math.random) {
	let previous: keyof typeof clips | undefined;
	let repeats = 0;
	function next() {
		let name: keyof typeof clips = random() < 0.55 ? "focus" : "curious";
		if (repeats === 2) name = previous === "focus" ? "curious" : "focus";
		repeats = name === previous ? repeats + 1 : 1;
		previous = name;
		const clip = clips[name];
		const [duration] = clip.keys[clip.keys.length - 1] as Keyframe;
		const rate = 0.94 + random() * 0.14;
		return { clip, duration, rate, length: duration / rate + 0.2 + random() * 0.8 };
	}
	let segment = next();
	let elapsed = 0;
	return (seconds: number): readonly [string, string] => {
		elapsed += seconds;
		while (elapsed >= segment.length) {
			elapsed -= segment.length;
			segment = next();
		}
		return sample(segment.clip, Math.min(elapsed * segment.rate, segment.duration));
	};
}

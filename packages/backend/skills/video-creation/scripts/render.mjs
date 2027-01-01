// Editable, headless motion study. No fonts, external assets or npm dependencies.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";

const { positionals, values } = parseArgs({
	allowPositionals: true,
	options: {
		seconds: { type: "string", default: "4" },
		size: { type: "string", default: "960x540" },
		silent: { type: "boolean" },
	},
});
const seconds = Number(values.seconds);
const [width, height] = values.size.split("x").map(Number);
if (
	positionals.length !== 1 ||
	!positionals[0].endsWith(".mp4") ||
	!/^\d+x\d+$/.test(values.size) ||
	![width, height].every((n) => n >= 128 && n <= 4096 && n % 2 === 0) ||
	!Number.isInteger(seconds) ||
	seconds < 1 ||
	seconds > 120
) {
	console.error("Usage: node render.mjs OUTPUT.mp4 [--seconds 1..120] [--size 960x540] [--silent]");
	process.exit(1);
}
const output = resolve(positionals[0]);
if (existsSync(output)) throw new Error("Choose a new output file");
const fps = 30;
const unit = Math.floor(Math.min(width, height) / 16) * 2;
const half = seconds / 2;
const color = (hex, size) => `color=c=0x${hex}:s=${size}:r=${fps}:d=${seconds}`;
// Two tiles converge on the beat. The flash at contact opens into a new field.
const layers = [
	`${color("10162e", values.size)}[night]`,
	`${color("50d2ca", values.size)}[day]`,
	`[night][day]overlay=enable='gte(t,${half})'[base]`,
	`${color("ffc568", `${unit}x${unit}`)}[gold]`,
	`${color("fff6da", `${unit}x${unit}`)}[ivory]`,
];
const travel = `pow(cos(PI*t/${seconds}),2)`;
const center = "(W-w)/2";
layers.push(
	`[base][gold]overlay=x='${center}-W*0.33*${travel}':y='(H-h)/2'[pass]`,
	`[pass][ivory]overlay=x='${center}+W*0.33*${travel}':y='(H-h)/2'[motion]`,
	`[motion]fade=in:d=${seconds * 0.1},fade=out:st=${seconds * 0.88}:d=${seconds * 0.12}[v]`,
);
if (!values.silent) {
	// A short, softly gated two-note cue aligned to the midpoint.
	layers.push(
		`aevalsrc='0.15*(sin(2*PI*440*t)+sin(2*PI*660*t))*exp(-7*abs(t-${half}))':s=48000:d=${seconds},afade=in:d=0.05,afade=out:st=${seconds - 0.05}:d=0.05[a]`,
	);
}
execFileSync(
	"ffmpeg",
	[
		"-nostdin",
		"-v",
		"error",
		"-n",
		"-filter_complex",
		layers.join(";"),
		"-map",
		"[v]",
		"-c:v",
		"libx264",
		"-pix_fmt",
		"yuv420p",
		"-crf",
		"18",
		...(values.silent ? [] : ["-map", "[a]", "-c:a", "aac"]),
		"-movflags",
		"+faststart",
		output,
	],
	{ stdio: "inherit" },
);
console.log(output);

// A bounded contact sheet, with labels from decoded PTS. No system fonts or npm packages.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const { positionals, values } = parseArgs({
	allowPositionals: true,
	options: {
		start: { type: "string", default: "0" },
		end: { type: "string" },
		count: { type: "string", default: "12" },
		consecutive: { type: "boolean" },
		full: { type: "boolean" },
	},
});
const start = Number(values.start);
const count = values.full ? 1 : Number(values.count);
if (
	positionals.length !== 2 ||
	!Number.isFinite(start) ||
	start < 0 ||
	!Number.isInteger(count) ||
	count < 1 ||
	count > 36 ||
	(values.end !== undefined && (values.consecutive || values.full || count === 1))
) {
	console.error(
		"Usage: node frames.mjs INPUT NEW_DIRECTORY [--start seconds] [--count 1..36] [--end seconds | --consecutive | --full]",
	);
	process.exit(1);
}
const [input, out] = positionals.map((path) => resolve(path));
if (!statSync(input).isFile()) throw new Error("Expected a local file");
const probe = JSON.parse(
	execFileSync(
		"ffprobe",
		[
			"-v",
			"error",
			"-protocol_whitelist",
			"file",
			"-select_streams",
			"V:0",
			"-show_entries",
			"stream=width,height,duration,start_time:format=duration,start_time",
			"-of",
			"json",
			input,
		],
		{ encoding: "utf8" },
	),
);
const video = probe.streams[0];
if (!video) throw new Error("No video stream");
const offset = Number(video.start_time ?? 0) - Number(probe.format.start_time ?? 0);
const duration = Number(video.duration) + offset;
const stop = Number.isFinite(duration) ? duration : Number(probe.format.duration);
const end = Math.min(Number(values.end ?? stop), Number.isFinite(stop) ? stop : Infinity);
if (!values.consecutive && count > 1 && !(Number.isFinite(end) && end > start))
	throw new Error("Provide --end greater than --start in seconds");
mkdirSync(out);

const width = 352,
	height = 198,
	footer = 28;
const bytes = width * height * 3;
const frames = [];
// Probe once per clip. Ubuntu 22.04 only has -vsync, newer FFmpeg removed it.
const syncArgs =
	spawnSync("ffmpeg", ["-fps_mode", "passthrough", "-version"], { stdio: "ignore" }).status === 0
		? ["-fps_mode", "passthrough"]
		: ["-vsync", "0"];
function sample(at, limit, last = false) {
	const filter = values.full
		? "showinfo"
		: `scale='if(gt(dar,16/9),${width},max(1,trunc(${height}*dar)))':'if(gt(dar,16/9),max(1,trunc(${width}/dar)),${height})',pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1,showinfo`;
	const result = spawnSync(
		"ffmpeg",
		[
			"-nostdin",
			"-hide_banner",
			"-xerror",
			"-copyts",
			"-start_at_zero",
			"-ss",
			(Math.floor(at * 1e6) / 1e6).toFixed(6),
			"-protocol_whitelist",
			"file",
			"-i",
			input,
			"-map",
			"0:V:0",
			"-vf",
			filter,
			...syncArgs,
			"-frames:v",
			String(limit),
			...(values.full
				? ["-f", "image2pipe", "-c:v", "png", "-"]
				: ["-f", "rawvideo", "-pix_fmt", "rgb24", "-"]),
		],
		{ maxBuffer: 96 * 1024 * 1024 },
	);
	if (result.error) throw result.error;
	const log = result.stderr.toString();
	if (result.status !== 0) throw new Error(log.slice(-1200));
	if (!result.stdout.length) return false;
	const base = log.match(/config in time_base:\s*(\d+)\/(\d+)/);
	const ticks = [...log.matchAll(/\bn:\s*\d+\s+pts:\s*(-?\d+)\s+pts_time:/g)];
	const total = values.full ? 1 : result.stdout.length / bytes;
	if (!base || !Number.isInteger(total) || ticks.length < total)
		throw new Error("Cannot match frames to PTS");
	for (let i = 0; i < total; i++) {
		const n = last ? total - i - 1 : i;
		const seconds = (Number(ticks[n][1]) * Number(base[1])) / Number(base[2]);
		if (values.end !== undefined && seconds >= end) continue;
		if (frames.length && frames.at(-1).seconds >= seconds) {
			if (last) return true;
			continue;
		}
		const data = values.full ? result.stdout : result.stdout.subarray(n * bytes, (n + 1) * bytes);
		frames.push({ seconds, data });
		if (last) return true;
	}
	return false;
}

if (values.consecutive || count === 1) sample(start, count);
else {
	// Seek independently so long clips do not require exporting every frame.
	for (let i = 0; i < count - 1; i++) sample(start + ((end - start) * i) / (count - 1), 1);
	// A long final hold may have no new frame near the end. Widen the seek
	// until we find its actual PTS or reach the previous sample.
	const floor = frames.at(-1)?.seconds ?? start;
	for (let span = 0.125; ; span *= 2) {
		const at = Math.max(floor, end - span);
		if (sample(at, 120, true) || at === floor) break;
	}
}
if (!frames.length) throw new Error("No frames in this interval. Check the stream and time range.");
const timestamps = frames.map(({ seconds }) => seconds);
const file = join(out, values.full ? "frame.png" : "sheet.png");
if (values.full) writeFileSync(file, frames[0].data, { flag: "wx" });
else compose();
writeFileSync(join(out, "times.json"), JSON.stringify(timestamps), { flag: "wx" });
console.log(JSON.stringify({ file, timestamps }));

function compose() {
	const columns = Math.min(4, Math.ceil(Math.sqrt(frames.length)));
	const stride = columns * width;
	const rows = Math.ceil(frames.length / columns) * (height + footer);
	const pixels = Buffer.alloc(rows * stride * 3, 20);
	// 3x5 bitmap digits, plus a decimal point. Times are in seconds, in reading order.
	const digits = [0x7b6f, 0x2492, 0x73e7, 0x73cf, 0x5bc9, 0x79cf, 0x79ef, 0x7249, 0x7bef, 0x7bcf];
	for (const [i, { seconds, data }] of frames.entries()) {
		const origin = (i % columns) * width + Math.floor(i / columns) * (height + footer) * stride;
		for (let y = 0; y < height; y++)
			data.copy(pixels, (origin + y * stride) * 3, y * width * 3, (y + 1) * width * 3);
		let x = 10;
		// Round down so seeking to a displayed time never skips the pictured frame.
		for (const char of (Math.floor(seconds * 1000) / 1000).toFixed(3)) {
			const mask = char === "." ? 2 : digits[Number(char)];
			for (let bit = 0; bit < 15; bit++) {
				if (!(mask & (1 << (14 - bit)))) continue;
				for (let dy = 0; dy < 3; dy++) {
					const index =
						(origin + (height + 6 + Math.floor(bit / 3) * 3 + dy) * stride + x + (bit % 3) * 3) * 3;
					pixels.fill(240, index, index + 9);
				}
			}
			x += 13;
		}
	}
	execFileSync(
		"ffmpeg",
		[
			"-nostdin",
			"-v",
			"error",
			"-n",
			"-f",
			"rawvideo",
			"-pix_fmt",
			"rgb24",
			"-s",
			`${stride}x${rows}`,
			"-i",
			"-",
			"-frames:v",
			"1",
			"-f",
			"image2",
			"-update",
			"1",
			file,
		],
		{ input: pixels },
	);
}

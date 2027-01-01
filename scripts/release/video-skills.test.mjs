import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { PNG } from "pngjs";
import { readBuiltinSkills, stageBuiltinSkills, videoSkills } from "../builtin-skills.mjs";
import { frameSyncArgs, verifySample, verifySkillExpansion } from "./packaged-video.mjs";
import { root } from "./plan.mjs";

async function setup(t) {
	const base = join(root, ".local/tmp/video-skill-tests");
	await mkdir(base, { recursive: true });
	const cwd = await mkdtemp(join(base, "剪辑 ' &-"));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	await stageBuiltinSkills(join(root, "packages/backend/skills"), cwd, videoSkills);
	const skills = join(cwd, "skills");
	const render = join(skills, "video-creation/scripts/render.mjs");
	const frames = join(skills, "video-understanding/scripts/frames.mjs");
	const clip = join(cwd, "sample #1.mp4");
	function sample(name, ...options) {
		return JSON.parse(execFileSync(process.execPath, [frames, clip, join(cwd, name), ...options], { cwd }));
	}
	return { cwd, skills, render, frames, clip, sample };
}

test("shipping requires each entry, guide and script but discovery needs no media tools", async (t) => {
	const { cwd, skills, render, clip } = await setup(t);
	const files = await readBuiltinSkills(skills, videoSkills);
	assert.equal(files.size, 6);
	assert.deepEqual((await readdir(skills)).sort(), ["video-creation", "video-understanding"]);
	const missing = spawnSync(process.execPath, [render, clip], { cwd, env: { ...process.env, PATH: cwd } });
	assert.notEqual(missing.status, 0);
	assert.match(missing.stderr.toString(), /ffmpeg ENOENT/);
	await assert.rejects(readFile(clip), { code: "ENOENT" });
	for (const [name, body] of files) {
		const file = join(skills, name);
		await rm(file);
		await assert.rejects(readBuiltinSkills(skills, videoSkills), { code: "ENOENT", path: file });
		await writeFile(file, body);
	}
});

test("Windows Skill expansion accepts SDK and composer line endings but requires only the full requested body", () => {
	const files = new Map([
		["video-creation/SKILL.md", "---\r\nname: video-creation\r\n---\r\nCreate\r\nExport\r\n"],
		["video-understanding/SKILL.md", "Inspect\r\nReview\r\n"],
	]);
	const verify = (input) => verifySkillExpansion(input, "video-creation", files);
	verify("Create\nExport");
	verify("Create\r\nExport");
	assert.throws(() => verify("Create"), /video-creation/);
	assert.throws(() => verify("Create\nExport\nInspect\nReview"), /video-understanding/);
});

const media = ["ffmpeg", "ffprobe"].every((cmd) => spawnSync(cmd, ["-version"]).status === 0);
const options = { skip: !media && "Requires FFmpeg + ffprobe" };
const ffmpeg = (...args) => execFileSync("ffmpeg", ["-nostdin", "-v", "error", "-xerror", ...args]);
const red = async (file, x, y) => {
	const { data, width } = PNG.sync.read(await readFile(file));
	return data[4 * (y * width + x)];
};

test("overview finds the last frame of a low-rate clip with a long final hold", options, async (t) => {
	const { clip, sample } = await setup(t);
	ffmpeg("-f", "lavfi", "-i", "testsrc2=size=160x120:rate=1:duration=4", "-c:v", "libx264", clip);
	assert.deepEqual(sample("two frames", "--count", "2").timestamps, [0, 3]);
	assert.deepEqual(sample("end before cut", "--count", "2", "--end", "3").timestamps, [0, 2]);
});

test(
	"a single black frame between sparse samples is recoverable by PTS on a variable-rate portrait clip",
	options,
	async (t) => {
		const { clip, sample } = await setup(t);
		ffmpeg(
			"-f",
			"lavfi",
			"-i",
			"color=white:s=160x240:r=30:d=1",
			"-vf",
			"drawbox=color=black:t=fill:enable='eq(n,5)',select='not(between(n,2,3))'",
			...frameSyncArgs("vfr"),
			"-c:v",
			"libx264",
			clip,
		);
		const sparse = sample("overview", "--count", "3");
		assert.deepEqual(sparse.timestamps, [0, 0.5, 29 / 30]);
		const dense = sample("review", "--consecutive", "--count", "6");
		assert.deepEqual(dense.timestamps, [0, 1 / 30, 4 / 30, 5 / 30, 6 / 30, 7 / 30]);
		assert.ok((await red(dense.file, 176, 99)) > 220);
		assert.ok((await red(dense.file, 176, 325)) < 10);
		const detail = sample("detail", "--start", "0.166", "--full");
		assert.deepEqual(detail.timestamps, [5 / 30]);
		assert.ok((await red(detail.file, 80, 120)) < 10);
		const range = sample("window", "--start", "0.1", "--end", "0.3", "--count", "3");
		assert.equal(range.timestamps.at(-1), 8 / 30);
	},
);

test(
	"the headless example exports the requested duration, motion and audio, and protects the source",
	options,
	async (t) => {
		const { cwd, render, clip, frames, sample } = await setup(t);
		const create = (path, ...args) =>
			execFileSync(process.execPath, [render, path, "--seconds", "2", "--size", "320x180", ...args], { cwd });
		create(clip);
		verifySample(clip);
		assert.throws(() => verifySample(clip, { maxDuration: 1 }), /duration exceeded/);
		const a = sample("a", "--full", "--start", "0.5");
		const b = sample("b", "--full", "--start", "1.5");
		assert.ok((await red(a.file, 20, 20)) < 35);
		assert.ok((await red(b.file, 20, 20)) > 60);
		const original = await readFile(clip);
		assert.notEqual(spawnSync(process.execPath, [render, clip]).status, 0);
		assert.deepEqual(await readFile(clip), original);
		const silent = join(cwd, "silent.mp4");
		create(silent, "--silent");
		verifySample(silent, { silent: true });
		assert.throws(() => verifySample(silent), /unexpected tracks/);
		await writeFile(silent, "broken");
		assert.notEqual(spawnSync(process.execPath, [frames, silent, join(cwd, "bad")]).status, 0);
	},
);

test("both staged video guides provide playable Markdown with matching, encoded frame references", async (t) => {
	const { skills } = await setup(t);
	for (const skill of ["video-creation", "video-understanding"]) {
		const guide = await readFile(join(skills, skill, "SKILL.md"), "utf8");
		const example = guide.match(
			/^\[.+?\]\(([^)]+%20[^)]+\.mp4)\)\n\n!\[.*?\]\(.+?\.png\) \[00:02\]\((.+?)#t=2\)$/m,
		);
		assert.ok(example);
		assert.equal(example[1], example[2]);
	}
});

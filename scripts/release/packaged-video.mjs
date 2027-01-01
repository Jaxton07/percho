// Offline model responses shared by packaged desktop and isolated Linux runtime sessions.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { readBuiltinSkills, videoSkills } from "../builtin-skills.mjs";

function run(id, script, ...args) {
	const windows = process.platform === "win32";
	const quoted = [script, ...args].map((s) => `'${s.replaceAll("'", windows ? "''" : "'\\''")}'`);
	return { id, name: windows ? "powershell" : "bash", args: { command: `node ${quoted.join(" ")}` } };
}

export function frameSyncArgs(mode) {
	const modern = spawnSync("ffmpeg", ["-fps_mode", mode, "-version"], { stdio: "ignore" });
	return modern.status === 0 ? ["-fps_mode", mode] : ["-vsync", mode === "passthrough" ? "0" : mode];
}

// Decode the exported example independently of the sampler and the model.
export function verifySample(file, { silent = false, maxDuration = 2 } = {}) {
	const { streams, format } = JSON.parse(
		execFileSync("ffprobe", ["-v", "error", "-show_streams", "-show_format", "-of", "json", file]),
	);
	assert.ok(Number(format.duration) <= maxDuration, "duration exceeded");
	assert.deepEqual(
		streams.map((s) => s.codec_type),
		silent ? ["video"] : ["video", "audio"],
		"unexpected tracks",
	);
	assert.deepEqual([streams[0].width, streams[0].height], [320, 180]);
	const decode = (...args) =>
		execFileSync("ffmpeg", ["-nostdin", "-v", "error", "-xerror", "-i", file, ...args, "-"]);
	const frames = decode(
		"-map",
		"0:v:0",
		"-vf",
		"scale=16:9",
		"-pix_fmt",
		"gray",
		...frameSyncArgs("passthrough"),
		"-f",
		"rawvideo",
	);
	const size = 16 * 9;
	assert.equal(frames.length, 60 * size);
	assert.ok(frames[45 * size] - frames[15 * size] > 60, "Missing background transition");
	if (!silent)
		assert.ok(
			decode("-map", "0:a:0", "-f", "s16le").some((x) => x !== 0),
			"Empty sound cue",
		);
}

function body(files, name) {
	return files
		.get(`${name}/SKILL.md`)
		.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "")
		.trim();
}

export function verifySkillExpansion(input, requested, files) {
	// SDK slash commands normalize CRLF. Composer references preserve the file's line endings.
	const text = input.replaceAll("\r\n", "\n");
	for (const name of Object.keys(videoSkills)) {
		const expanded = text.includes(body(files, name).replaceAll("\r\n", "\n"));
		assert.equal(expanded, name === requested, `Unexpected expansion state for ${name}`);
	}
}

export async function videoProbe(resources, cwd) {
	const root = join(resources, "skills");
	const files = await readBuiltinSkills(root, videoSkills);
	const clip = join(cwd, "demo clip.mp4");
	const sheet = join(cwd, "shot review");
	const png = join(sheet, "sheet.png");
	const scripts = {};
	let done = false;
	let explicitInput;
	return {
		async next(messages) {
			if (done) {
				const content = messages.findLast((m) => m.role === "user").content;
				explicitInput = typeof content === "string" ? content : content.map((p) => p.text).join("\n");
				return;
			}
			const prompt = messages
				.filter((m) => ["system", "developer"].includes(m.role))
				.map((m) => m.content)
				.join("\n");
			const results = new Map(
				messages.filter((m) => m.role === "tool").map((m) => [m.tool_call_id, m.content]),
			);
			const reads = [];
			for (const [name, [reference, script]] of Object.entries(videoSkills)) {
				const locations = [
					...prompt.matchAll(
						/<skill>\s*<name>([^<]+)<\/name>\s*<description>[^<]+<\/description>\s*<location>([^<]+)<\/location>/g,
					),
				]
					.filter((m) => m[1] === name)
					.map((m) => m[2].replaceAll("&apos;", "'").replaceAll("&amp;", "&"));
				assert.deepEqual(locations, [join(root, name, "SKILL.md")]);
				const [location] = locations;
				const entry = files.get(`${name}/SKILL.md`);
				assert.ok(!prompt.includes(body(files, name).split(/\r?\n/)[0]));
				if (!results.has(name)) {
					reads.push({ id: name, name: "read", args: { path: location } });
					continue;
				}
				assert.equal(results.get(name).trimEnd(), entry.trimEnd());
				const id = `${name}-ref`;
				if (!results.has(id))
					reads.push({ id, name: "read", args: { path: join(dirname(location), reference) } });
				else assert.equal(results.get(id).trimEnd(), files.get(`${name}/${reference}`).trimEnd());
				scripts[name] = join(dirname(location), script);
			}
			if (reads.length) return reads;
			if (!results.has("render"))
				return [run("render", scripts["video-creation"], clip, "--seconds", "2", "--size", "320x180")];
			assert.ok(results.get("render").includes(clip), results.get("render"));
			if (!results.has("frames"))
				return [run("frames", scripts["video-understanding"], clip, sheet, "--count", "4")];
			assert.ok(results.get("frames").includes("timestamps"), results.get("frames"));
			if (!results.has("sheet")) return [{ id: "sheet", name: "read", args: { path: png } }];
			verifySample(clip);
			const timestamps = JSON.parse(await readFile(join(sheet, "times.json"), "utf8"));
			assert.equal(timestamps.length, 4);
			assert.equal(timestamps[0], 0);
			assert.ok(timestamps.at(-1) > 1.9 && timestamps.at(-1) < 2);
			const url = `data:image/png;base64,${(await readFile(png)).toString("base64")}`;
			assert.ok(
				messages.some((m) => Array.isArray(m.content) && m.content.some((p) => p.image_url?.url === url)),
				"Model did not receive the contact sheet",
			);
			done = true;
		},
		async verify(invoke, sessionId, successText) {
			assert.ok(done, "Video skill session did not complete");
			const commands = await invoke("listSlashCommands", { sessionId });
			const { skills } = await invoke("getLoadedResources", { sessionId });
			const busy = async () =>
				(await invoke("getLoadedSessions")).find((s) => s.meta.sessionId === sessionId)?.streaming;
			const replies = async () =>
				(await invoke("getSessionMessages", { sessionId })).filter(
					(m) =>
						m.role === "assistant" &&
						m.text === successText &&
						m.stopReason !== "error" &&
						m.stopReason !== "aborted",
				).length;
			const deadline = Date.now() + 30000;
			for (const name of Object.keys(videoSkills)) {
				const matches = commands.filter((c) => c.name === `skill:${name}`);
				assert.equal(matches.length, 1);
				// next() checks the actual model-visible path. Settings must not expose the built-in switch.
				const { skillId } = matches[0];
				assert.ok(skillId, `Missing command identity for ${name}`);
				assert.ok(
					!skills.some((s) => s.id === skillId || s.path === join(root, name, "SKILL.md")),
					`Packaged Skill exposed in settings: ${name}`,
				);
				const input =
					name === "video-creation"
						? { text: `/skill:${name} sample request` }
						: {
								text: "sample request",
								document: {
									version: 1,
									parts: [
										{ type: "skill", label: name, id: skillId },
										{ type: "text", text: " sample request" },
									],
								},
							};
				explicitInput = undefined;
				while (await busy()) {
					assert.ok(Date.now() < deadline, "Video session did not settle");
					await pause(50);
				}
				const before = await replies();
				await invoke("prompt", { sessionId, ...input });
				while (explicitInput === undefined || (await busy()) || (await replies()) <= before) {
					assert.ok(Date.now() < deadline, `Missing explicit Skill request for ${name}`);
					await pause(50);
				}
				verifySkillExpansion(explicitInput, name, files);
				assert.ok(explicitInput.includes("sample request"));
			}
		},
	};
}

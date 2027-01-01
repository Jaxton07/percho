import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { createCheckpoint } from "./checkpoint.mjs";
import { desktopOverrides, withDesktop } from "./desktop.mjs";
import { validateRunOwner, validateWorkPath } from "./paths.mjs";

const id = "perf-chat-media";
function history(cwd, turns) {
	const timestamp = "2026-01-01T00:00:00.000Z";
	const entries = [{ type: "session", version: 3, id, cwd, timestamp }];
	const append = (message) => {
		const i = entries.length;
		entries.push({
			type: "message",
			timestamp,
			id: `e${i}`,
			parentId: i === 1 ? null : `e${i - 1}`,
			message: { timestamp: i, ...message },
		});
	};
	const frames = [1, 2, 3, 4].map((i) => `![frame](./frame${i}.jpg) [00:0${i}](./video.mp4#t=${i})`);
	for (let i = 0; i < turns; i++) {
		append({ role: "user", content: [{ type: "text", text: `Review ${i}` }] });
		const text =
			i === turns - 1
				? [
						"[Film](./video.mp4)",
						...frames,
						"[Music](./music.wav)",
						"Sources: [A](https://example.org/a), [B](https://example.org/b)",
					].join("\n\n")
				: `See [example ${i}](https://example.org/${i}).`;
		append({
			role: "assistant",
			content: [{ type: "text", text }],
			stopReason: "stop",
			model: "synthetic",
			provider: "synthetic",
			api: "openai-completions",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		});
	}
	return `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`;
}

// Executed inside the isolated production renderer via CDP.
async function openHistory(moduleFile, file, id) {
	const m = await import(moduleFile);
	const begin = performance.now();
	const opened = await m.diagSessions.getState().openFromHistory(file);
	if (!opened?.ok || opened.meta.sessionId !== id || opened.meta.sessionFile !== file)
		throw Error("Unexpected media history");
	for (;;) {
		const q = (s) => document.querySelector(s);
		const video = q(".media-film video");
		if (
			m.diagHistoryReady(id) &&
			video?.duration >= 5 &&
			q("audio")?.duration >= 5 &&
			q('.media-wave[data-wave="true"]') &&
			document.querySelectorAll(".media-source").length === 2 &&
			document.querySelectorAll(".media-stills img").length === 4
		) {
			video.muted = true;
			await Promise.all([...document.querySelectorAll(".media-stills img")].map((img) => img.decode()));
			return performance.now() - begin;
		}
		if (performance.now() - begin > 15000) throw Error("Media not ready");
		await new Promise((r) => setTimeout(r, 20));
	}
}
async function settleHistory() {
	const el = document.querySelector(".chat-scrollbar");
	let last = -1,
		stable = 0;
	for (let i = 0; i < 120; i++) {
		await new Promise((r) => requestAnimationFrame(r));
		if (el.scrollHeight === last && Math.abs(el.scrollTop + el.clientHeight - last) < 2) stable++;
		else stable = 0;
		if (stable >= 8) return true;
		last = el.scrollHeight;
		el.scrollTop = last;
	}
	throw Error("Unstable scroll layout");
}
async function sample(second) {
	const q = (s) => document.querySelector(s);
	const frame = () => new Promise((r) => requestAnimationFrame(r));
	const video = q(".media-film video");
	const scroll = q(".chat-scrollbar");
	const button = q(`.media-stills [data-time="${second}"]`);
	const visible = video.getBoundingClientRect();
	const view = scroll.getBoundingClientRect();
	if (!video.isConnected || visible.bottom <= view.top || visible.top >= view.bottom)
		throw Error("Playback target outside viewport");
	const start = performance.now();
	let seeked, seek;
	video.addEventListener(
		"seeked",
		() => {
			seeked = performance.now() - start;
		},
		{ once: true },
	);
	const onFrame = (_, meta) => {
		if (meta.mediaTime >= second - 1 / 30 && meta.mediaTime < second + 0.5 && !video.seeking)
			seek = performance.now() - start;
		else video.requestVideoFrameCallback(onFrame);
	};
	button.click();
	video.requestVideoFrameCallback(onFrame);
	while (seek === undefined || seeked === undefined || video.paused) {
		if (performance.now() - start > 4000) throw Error("Missing decoded target frame");
		await frame();
	}
	const frames = [];
	let prev = await frame();
	const limit = scroll.scrollHeight - scroll.clientHeight;
	if (limit < scroll.clientHeight) throw Error("Missing scrollable history");
	let minTop = scroll.scrollTop;
	for (let i = 1; i <= 60; i++) {
		scroll.scrollTop = scroll.scrollHeight - scroll.clientHeight - 220 * Math.sin((i * Math.PI) / 60);
		minTop = Math.min(minTop, scroll.scrollTop);
		const stamp = await frame();
		frames.push(stamp - prev);
		prev = stamp;
	}
	if (!video.isConnected || video.currentTime <= second || scroll.scrollTop - minTop < 180)
		throw Error("Playback or scroll inactive");
	video.pause();
	const begin = performance.now();
	button.parentElement.querySelector(".media-picture").click();
	while (!q("dialog[data-image-preview] img")) {
		if (performance.now() - begin > 3000) throw Error("Gallery missing");
		await frame();
	}
	const image = q("dialog[data-image-preview] img");
	await image.decode();
	if (image.naturalWidth !== 1280 || image.src !== button.parentElement.querySelector("img").src)
		throw Error("Wrong gallery image");
	await frame();
	await frame();
	const preview = performance.now() - begin;
	q("dialog[data-image-preview] button[aria-label]").click();
	await frame();
	const editor = q('.composer-editor[contenteditable="true"]')?.getBoundingClientRect();
	if (q("dialog[data-image-preview]") || !editor || editor.top < 0 || editor.bottom > innerHeight)
		throw Error("Editor or gallery regression");
	return { second, seeked, seek, preview, frames };
}

export async function runChatMedia({ repo, runDir, env, profile, signal, cleanupResults, runCommand }) {
	assert.equal(env.PERCHO_PERF_RUN_DIR, runDir);
	validateRunOwner(repo, runDir, env.PERCHO_PERF_OWNER);
	const directory = validateWorkPath(repo, join(runDir, "work/chat-media"));
	const cwd = validateWorkPath(repo, join(runDir, "work/media-project"));
	await mkdir(cwd, { mode: 0o700 });
	const turns = profile === "full" ? 120 : 20;
	const rounds = profile === "full" ? 12 : 4;
	const raw = "raw/chat-media.json";
	const checkpoint = createCheckpoint(join(runDir, raw));
	const data = { status: "running", samples: [] };
	await runCommand(
		[
			"-nostdin",
			"-v",
			"error",
			"-f",
			"lavfi",
			"-i",
			"testsrc2=size=1280x720:rate=30:duration=6",
			"-f",
			"lavfi",
			"-i",
			"sine=frequency=440:duration=6",
			"-map",
			"0:v",
			"-c:v",
			"libx264",
			"-preset",
			"ultrafast",
			"-threads",
			"1",
			"-g",
			"30",
			"video.mp4",
			"-map",
			"1:a",
			"music.wav",
			"-map",
			"0:v",
			"-vf",
			"select=eq(mod(n\\,30)\\,0)*gt(n\\,0)",
			"-fps_mode",
			"vfr",
			"-frames:v",
			"4",
			"frame%d.jpg",
		],
		{ command: "ffmpeg", cwd, log: "chat-media.log", timeoutMs: 60000 },
	);
	const hash = createHash("sha256").update(history(".", turns));
	for (const name of ["video.mp4", "music.wav", "frame1.jpg", "frame2.jpg", "frame3.jpg", "frame4.jpg"])
		hash.update(await readFile(join(cwd, name)));
	await withDesktop(
		{ repo, directory, kind: "chat-media", env: desktopOverrides(env), signal, cleanupResults },
		async (host) => {
			const { renderer, agentDir, moduleFile } = host;
			assert.equal(agentDir, join(directory, "agent"));
			assert.equal(host.userDataDir, join(directory, "user-data-dev"));
			const file = validateWorkPath(repo, join(agentDir, "sessions", `${id}.jsonl`));
			new ProjectTrustStore(agentDir).set(cwd, true);
			await writeFile(file, history(cwd, turns), { flag: "wx", mode: 0o600 });
			await renderer.send("Emulation.setDeviceMetricsOverride", {
				width: 1100,
				height: 750,
				deviceScaleFactor: 2,
				mobile: false,
			});
			data.viewport = await renderer.eval("({width:innerWidth,height:innerHeight,dpr:devicePixelRatio})");
			data.ready = await renderer.eval(`(${openHistory})(...${JSON.stringify([moduleFile, file, id])})`);
			await checkpoint.save(data);
			// Row measurements can change the scroll range after history becomes readable.
			await renderer.eval(`(${settleHistory})()`);
			for (let i = 0; i <= rounds; i++) {
				signal.throwIfAborted();
				const row = await renderer.eval(`(${sample})(${1 + (i % 4)})`);
				data.samples.push({ ...row, warmup: i === 0 });
				await checkpoint.save(data);
			}
		},
	);
	data.status = "passed";
	await checkpoint.save(data);
	const rows = data.samples.slice(1);
	const metrics = [{ name: "ready", value: data.ready }];
	for (const key of ["frames", "seek", "preview"]) {
		const values = rows.flatMap((row) => row[key]).sort((a, b) => a - b);
		for (const [stat, p] of [
			["median", 0.5],
			["p95", 0.95],
			["max", 1],
		])
			metrics.push({ name: `${key}.${stat}`, value: values[Math.ceil(p * values.length) - 1] });
	}
	return {
		status: "passed",
		metrics: metrics.map((m) => ({ ...m, unit: "ms", lowerIsBetter: true })),
		rawFiles: [raw],
		contract: {
			version: 1,
			mode: "built-renderer",
			viewport: data.viewport,
			fixtureHash: hash.digest("hex"),
			parameters: { turns, rounds },
		},
		notes: [
			"One history load. One warmup excluded from seek, preview and scroll frame intervals. DOM actions and rAFs, not display latency.",
		],
	};
}

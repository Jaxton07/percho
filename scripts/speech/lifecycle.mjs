// Model the app's warm process limit, including reloads, on the same labeled input as bench.mjs.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";

const [manifest, pack] = process.argv.slice(2);
const samples = JSON.parse(readFileSync(manifest, "utf8"));
const tmp = mkdtempSync(join(tmpdir(), "percho-bench-"));
const batch = join(tmp, "batch.json");
const groups = {};
let peakMiB = 0,
	audioMs = 0,
	initMs = 0;
const start = performance.now();
try {
	for (let i = 0; i < samples.length; i += 10) {
		const items = samples
			.slice(i, i + 10)
			.map((s) => ({ ...s, file: relative(tmp, resolve(dirname(manifest), s.file)) }));
		writeFileSync(batch, JSON.stringify(items));
		const run = spawnSync(process.execPath, [join(import.meta.dirname, "bench.mjs"), batch, pack, "--app"], {
			encoding: "utf8",
		});
		if (run.error) throw run.error;
		if (run.status !== 0) throw new Error(run.stderr);
		const stats = JSON.parse(run.stderr.split("\n").find((line) => line.startsWith("{")));
		console.log(JSON.stringify(stats));
		peakMiB = Math.max(peakMiB, stats.peakMiB);
		audioMs += stats.audioMs;
		initMs += stats.initMs;
		for (const [language, group] of Object.entries(stats.groups)) {
			groups[language] ??= { n: 0, errors: 0, units: 0 };
			const sum = groups[language];
			sum.n += group.n;
			sum.errors += group.errors;
			sum.units += group.units;
		}
	}
	const wallMs = performance.now() - start;
	console.error(JSON.stringify({ groups, peakMiB, audioMs, initMs, wallMs, rtf: wallMs / audioMs }));
} finally {
	rmSync(tmp, { recursive: true, force: true });
}

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { runSubagent } from "./subagent.mjs";

const percentile = (values, p) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * p) - 1] ?? 0;

export async function runTraceResources(context) {
	const available = ["normal-read", "normal-write", "slow", "stalled", "stalled-read", "cleanup", "startup"];
	const scenarios = context.scenario ? context.scenario.split(",") : available;
	assert(
		scenarios.every((name) => available.includes(name)) && new Set(scenarios).size === scenarios.length,
		"Unknown or duplicate trace resource scenario",
	);
	const results = [];
	for (const scenario of scenarios) {
		console.log(`Trace resource scenario: ${scenario}`);
		const result = await runSubagent({ ...context, traceScenario: scenario });
		results.push(result);
		const raw = JSON.parse(await readFile(join(context.runDir, result.rawFiles[0]), "utf8"));
		for (const sample of raw.samples) {
			assert(
				sample.inputP95Ms <= 50 && sample.frameP95Ms <= 2 * sample.refreshPeriodMs,
				`${scenario}: input/frame budget exceeded`,
			);
			assert(
				sample.trace.samples.every((s) => s.queuedBytes + s.inFlightBytes <= 8 * 1024 ** 2),
				`${scenario}: shared buffer exceeded`,
			);
			assert(
				sample.trace.final.diskBytes + sample.trace.final.reservedDiskBytes <= 8 * 1024 ** 3,
				`${scenario}: disk did not converge`,
			);
			if (sample.recovery) {
				assert(
					percentile(
						sample.recovery.interactions.map((x) => x.ms),
						0.95,
					) <= 50,
					`${scenario}: recovery input budget exceeded`,
				);
				assert(
					percentile(sample.recovery.frames, 0.95) <= 2 * sample.refreshPeriodMs,
					`${scenario}: recovery frame budget exceeded`,
				);
			}
		}
	}
	return {
		status: "passed",
		contract: {
			version: 1,
			mode: "built-renderer",
			viewport: results[0].contract.viewport,
			fixtureHash: createHash("sha256")
				.update(JSON.stringify(results.map((r) => r.contract)))
				.digest("hex"),
			parameters: {
				scenarios,
				launches: context.profile === "full" ? 3 : 1,
				bufferBytes: 8 * 1024 ** 2,
				diskBytes: 8 * 1024 ** 3,
			},
		},
		metrics: results.flatMap((r, i) => r.metrics.map((m) => ({ ...m, name: `${scenarios[i]}.${m.name}` }))),
		rawFiles: results.flatMap((r) => r.rawFiles),
		notes: [
			"Real SDK, successful tools, persisted/reopened history and production renderer. Only diagnostic I/O is faulted. Sparse logical files test disk limits without physical exhaustion. Main/renderer spikes and recovery samples remain in raw evidence.",
		],
	};
}

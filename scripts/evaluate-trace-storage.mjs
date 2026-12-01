import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { parseArgs } from "node:util";
import { createGunzip, createGzip } from "node:zlib";

// Offline experiment only. Never changes the production trace reader or writer.
const repo = process.cwd();
const { values } = parseArgs({ options: { source: { type: "string" } } });
assert(values.source, "Use --source=.local/test/performance/<captured-run>/work/<suite>/launch-1/agent");
const source = resolve(values.source);
assert(
	source.startsWith(`${join(repo, ".local/test/performance")}/`),
	"Use an isolated captured performance run",
);
const output = join(repo, ".local/tmp/trace-storage", randomUUID());
await mkdir(output, { recursive: true, mode: 0o700 });
async function files(directory, accept) {
	const result = [];
	for (const entry of await readdir(directory, { withFileTypes: true })) {
		const path = join(directory, entry.name);
		if (entry.isDirectory()) result.push(...(await files(path, accept)));
		else if (entry.isFile() && accept(path)) result.push(path);
	}
	return result.sort();
}
const hash = (value) => createHash("sha256").update(value).digest("hex");
const capturedFiles = await files(source, (path) => /\/traces\/trace-[^/]+\.jsonl$/.test(path));
assert(capturedFiles.length > 0);
const captured = Buffer.concat(await Promise.all(capturedFiles.map((file) => readFile(file))));
const rows = captured.toString("utf8").trim().split("\n").map(JSON.parse);
const phases = {};
const argumentCopies = {};
for (const row of rows) {
	const type = row.type === "message_update" ? `message_update.${row.assistantMessageEvent.type}` : row.type;
	phases[type] ??= { events: 0, bytes: 0 };
	const phase = phases[type];
	phase.events++;
	phase.bytes += Buffer.byteLength(`${JSON.stringify(row)}\n`);
	const argumentsInPhase = [];
	if (
		row.type === "message_update" &&
		row.assistantMessageEvent.type === "toolcall_end" &&
		row.assistantMessageEvent.toolCall.name === "write"
	)
		argumentsInPhase.push(row.assistantMessageEvent.toolCall.arguments);
	if (row.type === "tool_execution_start" && row.toolName === "write") argumentsInPhase.push(row.args);
	if (["message_end", "turn_end"].includes(row.type))
		for (const block of row.message?.content ?? [])
			if (block.type === "toolCall" && block.name === "write") argumentsInPhase.push(block.arguments);
	for (const args of argumentsInPhase) {
		argumentCopies[type] ??= { copies: 0, bytes: 0 };
		argumentCopies[type].copies++;
		argumentCopies[type].bytes += Buffer.byteLength(JSON.stringify(args));
	}
}
// Actual project sources, rather than a repeated sentence, represent ordinary large write arguments.
const sourceFiles = (await files(join(repo, "packages/backend/src"), (file) => file.endsWith(".ts"))).slice(
	0,
	80,
);
const code = await Promise.all(sourceFiles.map((file) => readFile(file, "utf8")));
let seed = 0x205;
const noise = Buffer.alloc(2 * 1024 ** 2);
for (let i = 0; i < noise.length; i++) {
	seed ^= seed << 13;
	seed ^= seed >>> 17;
	seed ^= seed << 5;
	noise[i] = seed & 255;
}
const json = (content) =>
	Buffer.from(
		`${JSON.stringify({ ts: 1, type: "trace_custom", kind: "representative-content", data: { content } })}\n`,
	);
const samples = {
	captured,
	"source-code": Buffer.concat(code.map(json)),
	"incompressible-base64": json(noise.toString("base64")),
	"repeated-text-only-stress": json("测试内容\n".repeat(200000)),
};
const measurements = [];
for (const [name, data] of Object.entries(samples)) {
	const file = join(output, `${name}.jsonl`);
	await writeFile(file, data);
	for (const level of [0, 1, 6]) {
		const target = `${file}.${level ? `gzip-${level}` : "plain-copy"}`;
		const temporary = `${target}.tmp`;
		const delay = monitorEventLoopDelay({ resolution: 1 });
		delay.enable();
		const cpu = process.cpuUsage(),
			start = performance.now();
		if (level) await pipeline(createReadStream(file), createGzip({ level }), createWriteStream(temporary));
		else await pipeline(createReadStream(file), createWriteStream(temporary));
		await rename(temporary, target);
		const encodeMs = performance.now() - start,
			encodeCpu = process.cpuUsage(cpu);
		const size = (await stat(target)).size;
		const decodedHash = createHash("sha256"),
			decodeCpuStart = process.cpuUsage(),
			decodeStart = performance.now();
		const sink = new Transform({
			transform(chunk, _encoding, done) {
				decodedHash.update(chunk);
				done();
			},
		});
		if (level) await pipeline(createReadStream(target), createGunzip(), sink);
		else await pipeline(createReadStream(target), sink);
		const decodeMs = performance.now() - decodeStart,
			decodeCpu = process.cpuUsage(decodeCpuStart);
		delay.disable();
		assert.equal(
			decodedHash.digest("hex"),
			hash(data),
			"Byte identity preserves every replay prefix and fact",
		);
		measurements.push({
			name,
			level,
			inputBytes: data.length,
			outputBytes: size,
			ratio: size / data.length,
			encodeMs,
			encodeCpuMs: (encodeCpu.user + encodeCpu.system) / 1000,
			decodeMs,
			decodeCpuMs: (decodeCpu.user + decodeCpu.system) / 1000,
			eventLoopMaxMs: delay.max / 1e6,
			eventLoopP95Ms: delay.percentile(95) / 1e6,
			// Rename has no overlapping temporary/result copy; source remains until successful publication.
			transactionPeakLogicalBytes: data.length + size,
			byteIdentity: true,
		});
		await rm(target);
	}
}
const failures = [];
for (const mode of ["write-failed", "cancelled", "concurrent-cleanup"]) {
	const file = join(output, `${mode}.jsonl`),
		temporary = `${file}.gz.tmp`,
		target = `${file}.gz`;
	await writeFile(file, samples["source-code"]);
	const controller = new AbortController();
	let chunks = 0;
	const fault = new Transform({
		transform(chunk, _encoding, done) {
			chunks++;
			if (mode === "write-failed") return done(new Error("Isolated compression output failure"));
			if (mode === "concurrent-cleanup") {
				void rm(file).then(() => {
					controller.abort();
					done(null, chunk);
				}, done);
				return;
			}
			controller.abort();
			done(null, chunk);
		},
	});
	let failed = false;
	try {
		// Cleanup owns cancellation before removing source/output; publication never runs after this abort.
		await pipeline(createReadStream(file), createGzip({ level: 1 }), fault, createWriteStream(temporary), {
			signal: controller.signal,
		});
		await rename(temporary, target);
	} catch {
		failed = true;
	} finally {
		await rm(temporary, { force: true });
	}
	assert(failed && chunks > 0);
	const remaining = await readdir(output);
	assert(!remaining.includes(`${mode}.jsonl.gz`) && !remaining.includes(`${mode}.jsonl.gz.tmp`));
	if (mode !== "concurrent-cleanup") assert.equal(hash(await readFile(file)), hash(samples["source-code"]));
	failures.push({
		mode,
		sourcePreserved: mode !== "concurrent-cleanup",
		noPublishedOutput: true,
		noTemporaryFile: true,
	});
}
await writeFile(
	join(output, "results.json"),
	JSON.stringify(
		{
			version: 1,
			source,
			capturedFiles,
			capturedBytes: captured.length,
			capturedEvents: rows.length,
			phases,
			argumentCopies,
			sourceFiles,
			measurements,
			failures,
			productionAdopted: false,
		},
		null,
		2,
	),
);
console.log(output);

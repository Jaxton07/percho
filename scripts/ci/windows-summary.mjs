import { appendFileSync, closeSync, openSync, readSync } from "node:fs";
import { parseArgs } from "node:util";

const { values } = parseArgs({
	options: Object.fromEntries(
		[
			"timeline",
			"output",
			"source-run",
			"package-sha",
			"build-sha",
			"script-sha",
			"artifact-url",
			"artifact-name",
		].map((key) => [key, { type: "string" }]),
	),
});
const env = process.env;
const file = values.timeline ?? env.PERCHO_WINDOWS_TIMELINE;
const output = values.output ?? env.GITHUB_STEP_SUMMARY;
const clean = (value) =>
	String(value ?? "unknown")
		.slice(0, 240)
		.replace(/[\r\n\t]/g, " ")
		.replace(/[&<>`*_[\]\\]/g, (c) => `&#${c.charCodeAt(0)};`);
const lines = [
	env.PERCHO_WINDOWS_REPORT_KIND === "pr"
		? "## Windows package acceptance evidence (PR self-reported)"
		: "## Windows package acceptance evidence",
	`- Source run/attempt: ${clean(values["source-run"] ?? env.PERCHO_WINDOWS_SOURCE_RUN ?? (env.GITHUB_RUN_ID && `${env.GITHUB_RUN_ID}/${env.GITHUB_RUN_ATTEMPT ?? "?"}`))}`,
	`- Package SHA-256: ${clean(values["package-sha"] ?? env.PERCHO_WINDOWS_PACKAGE_SHA)}`,
	`- Build SHA: ${clean(values["build-sha"] ?? env.PERCHO_WINDOWS_BUILD_SHA)}`,
	`- Script SHA: ${clean(values["script-sha"] ?? env.PERCHO_WINDOWS_SCRIPT_SHA ?? env.GITHUB_SHA)}`,
];
const artifactUrl = values["artifact-url"] ?? env.PERCHO_WINDOWS_TIMELINE_URL;
const artifactName = values["artifact-name"] ?? env.PERCHO_WINDOWS_TIMELINE_ARTIFACT;
if (/^https:\/\/[a-z0-9.-]+\/[a-z0-9_.%/?=&-]{1,512}$/i.test(artifactUrl ?? ""))
	lines.push(`- [Structured timeline artifact](${artifactUrl})`);
else if (artifactName) lines.push(`- Timeline artifact (if uploaded): ${clean(artifactName)}`);

const scenarios = new Map();
let firstFailure;
let incomplete = false;
if (file) {
	try {
		const fd = openSync(file, "r");
		try {
			const buffer = Buffer.alloc(256 * 1024);
			const size = readSync(fd, buffer, 0, buffer.length, 0);
			const records = buffer.toString("utf8", 0, size).split("\n");
			incomplete ||= !!records.pop() || size === buffer.length;
			for (const line of records) {
				try {
					const event = JSON.parse(line);
					if (typeof event.scenario !== "string" || typeof event.phase !== "string") throw new Error();
					if (!scenarios.has(event.scenario)) scenarios.set(event.scenario, []);
					scenarios.get(event.scenario).push(event);
					if (event.result === "failed" && event.phase !== "cleanup") firstFailure ??= event;
				} catch {
					incomplete = true;
				}
			}
		} finally {
			closeSync(fd);
		}
	} catch (error) {
		if (error.code !== "ENOENT") incomplete = true;
	}
}
const label = (event) => `${clean(event.phase)} (${clean(event.source)}, +${clean(event.elapsedMs)} ms)`;
const describe = (event) => `${label(event)}: ${clean(event.detail?.message)}`;
const cleanupPhases = new Set([
	"cleanup",
	"before-cleanup",
	"after-cleanup",
	"host-exit-during-cleanup",
	"stderr",
]);
const isSuccess = (event) =>
	event.result === "observed" &&
	!cleanupPhases.has(event.phase) &&
	(event.phase !== "host-exit" || (event.detail?.actual === event.detail?.expected && !event.detail?.signal));
lines.push(
	firstFailure
		? `- First failure: ${clean(firstFailure.scenario)} / ${describe(firstFailure)}`
		: "- First failure: not recorded (not a pass verdict).",
);
if (!scenarios.size) lines.push("- No timeline events available; state and outcome unknown.");
if (incomplete) lines.push("- Timeline incomplete; showing only available evidence.");

for (const [scenario, events] of [...scenarios].slice(0, 12)) {
	const failedAt = events.findIndex((event) => event.result === "failed" && event.phase !== "cleanup");
	const beforeFailure = failedAt === -1 ? events : events.slice(0, failedAt);
	const last = beforeFailure.findLast(isSuccess);
	const beforeCleanup = events.find(
		(event) => event.phase === "before-cleanup" && event.result === "observed",
	);
	lines.push("", `### ${clean(scenario)}`);
	if (last) {
		const gap =
			failedAt === -1 ? "" : `; gap to failure ${clean(events[failedAt].elapsedMs - last.elapsedMs)} ms`;
		lines.push(`- Last success: ${label(last)}${gap}`);
	}
	if (beforeCleanup)
		lines.push(
			`- Before cleanup: host=${clean(beforeCleanup.detail?.host)}; wrapper=${clean(beforeCleanup.detail?.wrapper)}; leaf=${clean(beforeCleanup.detail?.leaf)}`,
		);
	else lines.push("- Before cleanup: unknown (not recorded).");
	const native =
		events.findLast((event) => event.phase === "host-exit" && event.result === "observed") ??
		events.findLast((event) => event.phase === "host-exit");
	if (native)
		lines.push(
			`- Native exit: expected=${clean(native.detail?.expected)}; actual=${clean(native.detail?.actual ?? native.detail?.signal)}`,
		);
	const detach = events.findLast((event) => event.phase === "debugger-disconnect");
	if (detach)
		lines.push(
			`- Debugger disconnect: ${detach.result === "observed" ? "handshake confirmed" : "handshake not confirmed"}`,
		);
	const cdp = events.find((event) => event.phase === "sdk-close-cdp" && event.result === "requested");
	const ipc = events.findLast((event) => event.phase === "sdk-close-ipc");
	if (cdp) lines.push("- SDK close CDP: request sent to renderer.");
	if (ipc)
		lines.push(
			`- SDK close IPC dispatch: ${ipc.result === "observed" ? "confirmed by renderer reply" : ipc.result === "not-run" ? "not run" : "unknown"}.`,
		);
	const close = events.find((event) => event.phase === "sdk-close-return" && event.result === "observed");
	if (close) lines.push(`- SDK close IPC: ${clean(close.detail?.durationMs)} ms`);
	const stderr = events.findLast((event) => event.phase === "stderr");
	if (stderr) lines.push(`- Redacted stderr tail: ${clean(stderr.detail?.tail)}`);
	const cleanup = events.filter((event) => event.phase === "cleanup");
	const failures = cleanup.filter((event) => event.result === "failed");
	const rechecked = events.filter((event) => event.phase === "after-cleanup" && event.result === "observed");
	if (cleanup.some((event) => event.result === "requested")) {
		const confirmed = rechecked.map((event) => clean(event.source)).join(", ");
		lines.push(
			`- Cleanup: requested; verified by ${confirmed || "no recorded recheck"}${failures.length ? "; errors below" : ""}.`,
		);
	} else lines.push("- Cleanup: not recorded.");
	for (const failure of failures.slice(0, 4)) lines.push(`- Cleanup error: ${describe(failure)}`);
	if (failures.length > 4) lines.push("- More cleanup errors in the timeline.");
}
const markdown = `${lines.join("\n")}\n\n`;
if (output) appendFileSync(output, markdown);
else process.stdout.write(markdown);

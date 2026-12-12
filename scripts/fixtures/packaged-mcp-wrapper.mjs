// Used by the Windows packaged SDK acceptance and the standalone pipe preflight. The leaf deliberately
// keeps inherited stdio handles open, even after stdin EOF and the wrapper's exit.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [role, root, token, fault] = process.argv.slice(2);
assert.equal(process.platform, "win32");
assert.match(token, /^[a-f\d-]{36}$/);
assert.ok(["wrapper", "leaf"].includes(role));
assert.ok(fault === undefined || ["leaf-exits", "no-inherit"].includes(fault));
const gate = join(root, `release-${token}`);
function record(name, pid) {
	const path = join(root, `${name}-${token}.pid`);
	writeFileSync(`${path}.tmp`, String(pid), { flag: "wx" });
	renameSync(`${path}.tmp`, path);
}
record(role, process.pid);
// Last-resort fixture-only deadline if the external runner itself is interrupted.
// The hosted runner can spend minutes cold-starting the out-of-process identity probes.
// Keep this watchdog separate from the measured SDK close deadline (6.5 seconds).
setTimeout(() => process.exit(92), 600000);
if (role === "wrapper") {
	const leaf = spawn(process.execPath, [process.argv[1], "leaf", root, token, ...(fault ? [fault] : [])], {
		// A non-detached child belongs to libuv's kill-on-close Windows job;
		// that would close the pipes as soon as the wrapper exits. Keep the
		// real parent PID and inherited pipes, but not that job lifetime.
		detached: true,
		stdio: fault === "no-inherit" ? "ignore" : "inherit",
		windowsHide: true,
	});
	if (leaf.pid) record("leaf-launch", leaf.pid);
	leaf.once("error", (error) => {
		throw error;
	});
	leaf.once("exit", (code) =>
		process.exit(fault === "leaf-exits" && code === 0 && existsSync(gate) ? 0 : 93),
	);
	if (fault !== "leaf-exits") {
		setInterval(() => {
			if (existsSync(gate)) process.exit(0);
		}, 20);
	}
} else {
	if (fault === "leaf-exits") {
		setInterval(() => {
			if (existsSync(gate)) process.exit(0);
		}, 20);
	}
	await import("../fake-mcp-server.mjs");
}

// Only launched by the Windows packaged SDK acceptance scenario. The leaf deliberately
// keeps inherited stdio handles open, even after stdin EOF and the wrapper's exit.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [role, root, token] = process.argv.slice(2);
assert.equal(process.platform, "win32");
assert.match(token, /^[a-f\d-]{36}$/);
assert.ok(["wrapper", "leaf"].includes(role));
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
	const leaf = spawn(process.execPath, [process.argv[1], "leaf", root, token], {
		// A non-detached child belongs to libuv's kill-on-close Windows job;
		// that would close the pipes as soon as the wrapper exits. Keep the
		// real parent PID and inherited pipes, but not that job lifetime.
		detached: true,
		stdio: "inherit",
		windowsHide: true,
	});
	if (leaf.pid) record("leaf-launch", leaf.pid);
	leaf.once("error", (error) => {
		throw error;
	});
	leaf.once("exit", () => process.exit(93));
	const gate = join(root, `release-${token}`);
	setInterval(() => {
		if (existsSync(gate)) process.exit(0);
	}, 20);
} else {
	await import("../fake-mcp-server.mjs");
}

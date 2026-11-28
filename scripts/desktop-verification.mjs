#!/usr/bin/env node
import { start, status, stop } from "./desktop-verification/instance.mjs";

const [operation, handle] = process.argv.slice(2);
const controller = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"])
	process.once(signal, () => controller.abort(new Error("Verification cancelled")));
try {
	let result;
	if (operation === "start" && !handle) result = await start({ signal: controller.signal });
	else if (operation === "status" && handle) result = await status(handle);
	else if (operation === "stop" && handle) result = await stop(handle);
	else
		throw new Error("Usage: node scripts/desktop-verification.mjs start | status <handle> | stop <handle>");
	console.log(JSON.stringify(result));
	if (!result.ok) process.exitCode = 1;
} catch (error) {
	console.log(JSON.stringify({ ok: false, phase: "rejected", message: error.message }));
	process.exitCode = 1;
}

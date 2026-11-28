#!/usr/bin/env node
import { check, readEvidence } from "./desktop-verification/check.mjs";
import { start, status, stop } from "./desktop-verification/instance.mjs";

const [operation, handle, argument, offset, limit] = process.argv.slice(2);
const controller = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"])
	process.once(signal, () => controller.abort(new Error("Verification cancelled")));
try {
	let result;
	if (operation === "start" && !handle) result = await start({ signal: controller.signal });
	else if (operation === "status" && handle) result = await status(handle);
	else if (operation === "stop" && handle) result = await stop(handle);
	else if (operation === "check" && handle)
		result = await check(handle, argument ? JSON.parse(argument) : {}, { signal: controller.signal });
	else if (operation === "read" && handle)
		result = await readEvidence(
			handle,
			argument,
			offset === undefined ? 0 : Number(offset),
			limit === undefined ? 8000 : Number(limit),
		);
	else
		throw new Error(
			"Usage: desktop-verification.mjs start | status <handle> | stop <handle> | check <handle> [options-json] | read <handle> <evidence> [offset] [limit]",
		);
	console.log(JSON.stringify(result));
	if (!result.ok) process.exitCode = 1;
} catch (error) {
	console.log(JSON.stringify({ ok: false, phase: "rejected", message: error.message }));
	process.exitCode = 1;
}

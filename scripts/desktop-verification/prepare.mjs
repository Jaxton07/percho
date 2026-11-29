import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runProcess } from "../performance/process.mjs";
import { defaultRepo, freezeOutput, validateMode, verificationBase, withOutputLock } from "./artifacts.mjs";
import { privateEnvironment } from "./environment.mjs";

export async function readPreparation(preparation, { repo = defaultRepo } = {}) {
	assert.match(preparation ?? "", /^[a-f0-9-]{36}$/, "Unknown preparation handle");
	const directory = join(verificationBase(await realpath(repo)), "prepared", preparation);
	assert.equal(await realpath(directory), directory, "Preparation directory changed ownership");
	const result = JSON.parse(await readFile(join(directory, "preparation.json"), "utf8"));
	assert.equal(result.preparation, preparation);
	assert.equal(result.directory, directory);
	assert.equal(result.host, join(directory, "host"));
	return result;
}

/** Builds explicitly, then freezes that successful output while holding the same output lock. */
export async function prepare({
	repo = defaultRepo,
	mode = "production-file",
	timeoutMs = 600000,
	signal,
} = {}) {
	validateMode(mode);
	assert(Number.isInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 900000, "Invalid build timeout");
	repo = await realpath(repo);
	const preparation = randomUUID();
	const directory = join(verificationBase(repo), "prepared", preparation);
	await mkdir(directory, { recursive: true, mode: 0o700 });
	const result = {
		preparation,
		directory,
		host: join(directory, "host"),
		mode,
		ok: false,
		phase: "building",
		cleanup: { completed: true, errors: [] },
		command: { executable: "npm", args: ["run", "build"], cwd: repo, log: join(directory, "build.log") },
	};
	const deadline = new AbortController();
	const timer = setTimeout(() => deadline.abort(new Error("Build preparation timed out")), timeoutMs);
	const cancelled = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
	try {
		await withOutputLock(repo, async () => {
			const env = await privateEnvironment(directory);
			env.npm_config_update_notifier = "false";
			result.command.result = await runProcess({
				command: result.command.executable,
				args: result.command.args,
				cwd: repo,
				env,
				logFile: result.command.log,
				signal: cancelled,
			});
			cancelled.throwIfAborted();
			result.phase = "freezing";
			result.build = await freezeOutput(repo, result.host);
			cancelled.throwIfAborted();
			result.build.preparation = preparation;
			result.build.note =
				mode === "development"
					? "Command-built frozen main/preload; development renderer serves live source, not this renderer digest"
					: "Command-built frozen output; source revision not attested";
		});
		result.ok = true;
		result.phase = "prepared";
	} catch (error) {
		if (error.commandResult) result.command.result = error.commandResult;
		result.failure = { phase: result.phase, message: error.message, code: error.code };
		result.phase = error.code === "OUTPUT_BUSY" ? "busy" : "failed";
		if (error.cleanupResult) result.cleanup = error.cleanupResult;
	} finally {
		clearTimeout(timer);
	}
	await writeFile(join(directory, "preparation.json"), JSON.stringify(result, null, 2), {
		mode: 0o600,
		flag: "wx",
	});
	return result;
}

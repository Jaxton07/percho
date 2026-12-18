import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

/** One writer per isolated scenario. Labels/messages are trusted literals, never raw errors or output. */
export function createWindowsTimeline(file, scenario) {
	const started = performance.now();
	let failed = false;
	let lastStderr, writeError;
	try {
		mkdirSync(dirname(file), { recursive: true });
	} catch (error) {
		writeError = error;
	}
	const record = (phase, result, source, detail) => {
		// Can run from native process listeners, including while unwinding a failure.
		// Latch the error; only the caller's acceptance boundary can fail the run.
		if (writeError) return;
		try {
			appendFileSync(
				file,
				`${JSON.stringify({ scenario, phase, elapsedMs: Math.round(performance.now() - started), result, source, detail })}\n`,
				{ mode: 0o600 },
			);
		} catch (error) {
			writeError = error;
		}
	};
	return {
		record,
		assertWritten() {
			if (writeError)
				throw new Error("Windows acceptance evidence could not be written", { cause: writeError });
		},
		fail(phase, source, message) {
			if (failed) return;
			failed = true;
			record(phase, "failed", source, { message });
		},
		cleanupFailure(source, message) {
			record("cleanup", "failed", source, { message });
		},
		stderr(output, source) {
			// A denylist cannot reliably remove credentials, paths and payloads. Retain
			// only fixed labels for diagnostics we know; do not retain even their suffixes.
			const tail = output
				.slice(-8192)
				.trimEnd()
				.split(/\r?\n/)
				.filter(Boolean)
				.slice(-5)
				.map((line) => {
					if (line.startsWith("Debugger listening on ")) return "Debugger listening";
					if (line === "Debugger attached.") return "Debugger attached";
					if (line.startsWith("Waiting for the debugger to disconnect"))
						return "Waiting for the debugger to disconnect";
					if (/session_shutdown (?:派发失败|failed)/.test(line)) return "session_shutdown failed";
					return "[redacted]";
				})
				.join(" / ");
			if (tail && tail !== lastStderr) record("stderr", "observed", source, { tail });
			lastStderr = tail;
		},
	};
}

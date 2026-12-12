import assert from "node:assert/strict";
import { connect } from "../session-rendering-cdp.mjs";

/** Request normal Electron shutdown through this test child's main-process inspector. */
export async function expectNativeAppQuit(child, output, timeline) {
	const inspectorUrl = output.match(/Debugger listening on (ws:\/\/127\.0\.0\.1:\d+\/\S+)/)?.[1];
	assert(inspectorUrl, "Test application main inspector did not start");
	let detaching;
	await expectNativeExit(child, async () => {
		const main = await connect(Number(new URL(inspectorUrl).port), {
			select: (target) => target.type === "node",
			timeoutMs: 3000,
		});
		let owned = false;
		try {
			assert.equal(await main.eval("process.pid"), child.pid, "Main inspector must belong to test child");
			owned = true;
			timeline?.record("host-identity", "observed", "main-inspector", { pid: child.pid });
			timeline?.record("host-exit", "requested", "main-inspector", { expected: 0 });
			await main.eval(
				"setImmediate(()=>process.getBuiltinModule('module').createRequire(process.cwd()+'/package.json')('electron').app.quit());true",
			);
			timeline?.record("host-exit-request-return", "observed", "main-inspector");
		} finally {
			detaching = disconnectDebugger(main, owned ? timeline : undefined);
			await detaching;
		}
	});
	await detaching;
}

export async function disconnectDebugger(main, timeline) {
	if (!timeline) return main.close();
	timeline.record("debugger-disconnect", "requested", "main-inspector");
	const confirmed = await main.closeAndWait();
	timeline.record("debugger-disconnect", confirmed ? "observed" : "unknown", "main-inspector");
	return confirmed;
}

/** A quit request may destroy CDP before its reply; the native process is the receipt. */
export function expectNativeExit(child, request, { timeoutMs = 15000, exitCode = 0 } = {}) {
	return new Promise((resolve, reject) => {
		if (child.exitCode !== null || child.signalCode !== null) {
			reject(new Error("Application exited before quit was requested"));
			return;
		}
		let requestError;
		const finish = (error) => {
			clearTimeout(timer);
			child.removeListener("exit", exited);
			child.removeListener("error", failed);
			if (error) reject(error);
			else resolve();
		};
		const exited = (code, signal) =>
			finish(code === exitCode ? undefined : new Error(`Application exited with ${signal ?? code}`));
		const failed = (error) => finish(error);
		const timer = setTimeout(
			() => finish(new Error("Timed out: native process exit", { cause: requestError })),
			timeoutMs,
		);
		child.once("exit", exited);
		child.once("error", failed);
		// Observe errors without waiting for a CDP response that may never arrive.
		// An acknowledged request alone is also insufficient: exit(0) is mandatory.
		void Promise.resolve()
			.then(request)
			.catch((error) => {
				requestError = error;
			});
	});
}

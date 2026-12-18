import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { Server } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { connect } from "../session-rendering-cdp.mjs";
import { check, readEvidence } from "./check.mjs";
import { openPage, start, status, stop } from "./instance.mjs";
import { prepare } from "./prepare.mjs";
import { finishCleanup } from "./test-cleanup.mjs";

async function stopOwned(instance) {
	if (instance)
		assert.equal((await stop(instance.handle)).cleanup.completed, true, `Cleanup failed: ${instance.handle}`);
}

async function wait(label, predicate, timeoutMs = 10000) {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		if (await predicate()) return;
		assert(Date.now() < deadline, `Timed out: ${label}`);
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

test("a development instance whose Electron has exited reports its still-live service, then stops only itself", {
	skip: process.platform !== "darwin",
	timeout: 180000,
}, async (context) => {
	const built = await prepare({ mode: "development", signal: context.signal });
	assert.equal(built.ok, true, JSON.stringify(built.failure));
	let instance, existing, main, additional;
	try {
		existing = await start({ signal: context.signal });
		assert.equal(existing.ok, true, JSON.stringify(existing.failure));
		instance = await start({ mode: "development", preparation: built.preparation, signal: context.signal });
		assert.equal(instance.ok, true, JSON.stringify(instance.failure));
		main = await connect(instance.inspectPort, {
			select: (target) => target.type === "node",
			timeoutMs: 3000,
		});
		assert(await main.eval(`process.env.PERCHO_VERIFY_OWNER===${JSON.stringify(instance.handle)}`));
		await main.eval(
			`setImmediate(()=>process.getBuiltinModule('module').createRequire(process.cwd()+'/package.json')('electron').app.quit());true`,
		);
		main.close();
		main = undefined;
		await wait("owned Electron exit", () => {
			try {
				process.kill(instance.pid, 0);
				return false;
			} catch (error) {
				if (error.code === "ESRCH") return true;
				throw error;
			}
		});
		assert.equal((await fetch(`http://127.0.0.1:${instance.server.port}/`)).ok, true);
		const partial = await status(instance.handle);
		assert.equal(partial.phase, "partial", "A live development service must not be reported stopped");
		assert.equal(partial.ok, false);
		assert.equal(partial.page, undefined);
		assert.equal(partial.identity, undefined);
		assert(
			partial.remaining.some(
				(resource) => resource.kind === "development-server" && resource.pid === instance.server.pid,
			),
		);
		assert.equal((await status(existing.handle)).phase, "ready");
		assert.equal((await stop(instance.handle)).cleanup.completed, true);
		await assert.rejects(fetch(`http://127.0.0.1:${instance.server.port}/`));
		assert.equal((await status(existing.handle)).phase, "ready");
		additional = await start({ mode: "development", preparation: built.preparation, signal: context.signal });
		assert.equal(additional.ok, true, JSON.stringify(additional.failure));
		const kill = process.kill;
		try {
			process.kill = (pid, signal) => {
				if (pid === -additional.pid)
					throw Object.assign(new Error("Controlled desktop signal refusal"), { code: "EPERM" });
				return kill.call(process, pid, signal);
			};
			const failed = await stop(additional.handle);
			assert.equal(failed.cleanup.completed, false);
			assert.match(failed.cleanup.errors.join(" "), /signal refusal/);
			const stillRunning = await status(additional.handle);
			assert.equal(stillRunning.phase, "partial");
			assert(
				stillRunning.remaining.some(
					(resource) => resource.kind === "desktop" && resource.pid === additional.pid,
				),
			);
			assert(!stillRunning.remaining.some((resource) => resource.kind === "development-server"));
			await assert.rejects(fetch(`http://127.0.0.1:${additional.server.port}/`));
		} finally {
			process.kill = kill;
		}
		assert.equal((await stop(additional.handle)).cleanup.completed, true);
		assert.equal((await status(existing.handle)).phase, "ready");
	} finally {
		await finishCleanup([
			() => main?.close(),
			...[additional, instance, existing].map((instance) => () => stopOwned(instance)),
		]);
	}
});

test("three owned instances reject stale identities and occupied ports; evidence survives simultaneous stop", {
	skip: process.platform !== "darwin",
	timeout: 120000,
}, async (context) => {
	const instances = [];
	let originalState;
	let releaseRead, reading;
	let requests = 0;
	const occupied = http.createServer((_request, response) => {
		requests++;
		response.end("foreign port");
	});
	const rename = fs.rename;
	const readFile = fs.readFile;
	try {
		for (let i = 0; i < 3; i++) {
			const instance = await start({ signal: context.signal });
			instances.push(instance);
			assert.equal(instance.ok, true, JSON.stringify(instance.failure));
		}
		const [existing, first, second] = instances;
		assert.equal(new Set(instances.map((i) => i.pid)).size, 3);
		assert.equal(new Set(instances.flatMap((i) => [i.cdpPort, i.inspectPort])).size, 6);
		assert.equal(new Set(instances.map((i) => i.agentDir)).size, 3);
		const evidence = await check(
			first.handle,
			{ expression: "({pass:true,url:location.href})" },
			{ signal: context.signal },
		);
		assert.equal(evidence.business, "passed");
		const stateFile = join(first.directory, "instance.json");
		originalState = await fs.readFile(stateFile, "utf8");
		for (const patch of [
			{ pid: existing.pid, processStart: existing.processStart },
			{ processStart: "different process birth" },
		]) {
			await fs.writeFile(stateFile, JSON.stringify({ ...first, ...patch }));
			const rejected = await stop(first.handle);
			assert.equal(rejected.cleanup.completed, false);
			assert.match(rejected.cleanup.errors.join(" "), /ownership|birth/i);
			await fs.writeFile(stateFile, originalState);
			assert.equal((await status(first.handle)).phase, "ready");
			assert.equal((await status(existing.handle)).phase, "ready");
		}
		await new Promise((resolve) => occupied.listen(0, "127.0.0.1", resolve));
		await fs.writeFile(stateFile, JSON.stringify({ ...first, cdpPort: occupied.address().port }));
		await assert.rejects(status(first.handle), /ownership/i);
		assert.equal(requests, 0, "A stale port is refused before connecting to its occupant");
		await fs.writeFile(stateFile, originalState);
		let enteredRead;
		const atRead = new Promise((resolve) => {
			enteredRead = resolve;
		});
		const readGate = new Promise((resolve) => {
			releaseRead = resolve;
		});
		context.signal.addEventListener("abort", () => releaseRead(), { once: true });
		fs.readFile = async (...args) => {
			if (args[0] === join(first.directory, "evidence", `${evidence.evidence}.json`)) {
				enteredRead();
				await readGate;
			}
			return readFile(...args);
		};
		syncBuiltinESMExports();
		let readFinished = false;
		reading = readEvidence(first.handle, evidence.evidence).finally(() => {
			readFinished = true;
		});
		await Promise.race([atRead, reading]);
		assert.equal(readFinished, false);
		const closed = await stop(first.handle);
		assert.equal(closed.cleanup.completed, true);
		await assert.rejects(fetch(`http://127.0.0.1:${first.cdpPort}/json/list`));
		assert.equal(readFinished, false, "The actual read must span the completed stop");
		releaseRead();
		const part = await reading;
		fs.readFile = readFile;
		syncBuiltinESMExports();
		assert(JSON.parse(part.text).page.url.includes(first.handle));
		assert.equal((await status(existing.handle)).phase, "ready");
		assert.equal((await status(second.handle)).phase, "ready");
		// Hold two actual filesystem commits together: repeated stop must not share one temporary file.
		let writes = 0,
			release;
		const barrier = new Promise((resolve) => {
			release = resolve;
		});
		context.signal.addEventListener("abort", release, { once: true });
		fs.rename = async (source, target) => {
			if (target === join(second.directory, "instance.json")) {
				writes++;
				if (writes === 2) release();
				await barrier;
			}
			return rename(source, target);
		};
		syncBuiltinESMExports();
		const stopped = await Promise.all([stop(second.handle), stop(second.handle)]);
		assert.equal(writes, 2);
		assert(stopped.every((result) => result.cleanup.completed));
		assert.equal((await status(existing.handle)).phase, "ready");
	} finally {
		releaseRead?.();
		fs.rename = rename;
		fs.readFile = readFile;
		syncBuiltinESMExports();
		await finishCleanup([
			async () => {
				if (reading) await reading;
			},
			async () => {
				try {
					if (originalState && instances[1])
						await fs.writeFile(join(instances[1].directory, "instance.json"), originalState);
				} finally {
					await stopOwned(instances[1]);
				}
			},
			...[instances[0], instances[2]].map((instance) => () => stopOwned(instance)),
			async () => {
				if (occupied.listening) await new Promise((resolve) => occupied.close(resolve));
			},
		]);
	}
});

test("a real listener taking the allocated startup port is preserved and never mistaken for this desktop", {
	skip: process.platform !== "darwin",
	timeout: 120000,
}, async (context) => {
	let requests = 0,
		port,
		instance,
		existing;
	const occupied = http.createServer((_request, response) => {
		requests++;
		response.end("occupied");
	});
	const close = Server.prototype.close;
	try {
		existing = await start({ signal: context.signal });
		assert.equal(existing.ok, true, JSON.stringify(existing.failure));
		// At the native allocation boundary, let another actual server bind before startup can use the port.
		Server.prototype.close = function (...args) {
			if (!port && this !== occupied && this.listening) {
				port = this.address().port;
				return close.call(this, () => {
					occupied.once("error", (error) => this.emit("error", error));
					occupied.listen(port, "127.0.0.1", () => args[0]?.());
				});
			}
			return close.apply(this, args);
		};
		instance = await start({ signal: context.signal });
		Server.prototype.close = close;
		assert.equal(instance.ok, false);
		assert.match(instance.failure.message, /ownership/i);
		assert.equal(instance.cleanup.completed, true);
		assert.equal(requests, 0);
		assert.equal((await fetch(`http://127.0.0.1:${port}/`)).ok, true);
		assert.equal((await status(existing.handle)).phase, "ready");
	} finally {
		Server.prototype.close = close;
		await finishCleanup([
			...[instance, existing].map((instance) => () => stopOwned(instance)),
			async () => {
				if (occupied.listening) await new Promise((resolve) => occupied.close(resolve));
			},
		]);
	}
});

test("cancellation at an actual ready reply cannot return a successful or orphaned instance", {
	skip: process.platform !== "darwin",
	timeout: 120000,
}, async () => {
	const controller = new AbortController();
	const NativeSocket = globalThis.WebSocket;
	let observed = false,
		instance;
	class ObservedSocket extends NativeSocket {
		constructor(...args) {
			super(...args);
			this.addEventListener("message", ({ data }) => {
				const value = JSON.parse(String(data)).result?.result?.value;
				if (value?.ready === true && value.splash === false && typeof value.url === "string") {
					observed = true;
					controller.abort(new Error("Controlled cancellation at actual readiness"));
				}
			});
		}
	}
	try {
		globalThis.WebSocket = ObservedSocket;
		instance = await start({ signal: controller.signal });
		assert(observed, "The boundary must observe real product readiness, not a timer");
		assert.equal(instance.ok, false);
		assert.match(instance.failure.message, /cancellation at actual readiness/i);
		assert.equal(instance.cleanup.completed, true);
		assert.equal(instance.page.ready, true);
		await assert.rejects(fetch(`http://127.0.0.1:${instance.cdpPort}/json/list`));
	} finally {
		globalThis.WebSocket = NativeSocket;
		if (instance) assert.equal((await stop(instance.handle)).cleanup.completed, true);
	}
});

test("an owned window on the wrong document remains queryable but cannot produce passing page evidence", {
	skip: process.platform !== "darwin",
	timeout: 90000,
}, async (context) => {
	let instance, main;
	try {
		instance = await start({ signal: context.signal });
		assert.equal(instance.ok, true, JSON.stringify(instance.failure));
		main = await connect(instance.inspectPort, {
			select: (target) => target.type === "node",
			timeoutMs: 3000,
		});
		assert(await main.eval(`process.env.PERCHO_VERIFY_OWNER===${JSON.stringify(instance.handle)}`));
		const url =
			await main.eval(`(async()=>{const e=process.getBuiltinModule('module').createRequire(process.cwd()+'/package.json')('electron');
const window=e.BrowserWindow.getAllWindows().find(w=>w.webContents.getURL().split(/[?#]/)[0]===${JSON.stringify(instance.page.url)});
await window.loadURL('about:blank');return window.webContents.getURL()})()`);
		assert.equal(url, "about:blank");
		const current = await status(instance.handle);
		assert.equal(current.phase, "page-error");
		assert.equal(current.ok, false);
		assert.equal(current.identity.pid, instance.pid);
		assert.equal(current.page, undefined);
		const result = await check(instance.handle, { expression: "({pass:true})" }, { signal: context.signal });
		assert.equal(result.ok, false);
		assert.equal(result.business, "not-checked");
		assert.equal(result.failedAt, "connecting");
		assert(JSON.parse((await readEvidence(instance.handle, result.evidence)).text).error);
	} finally {
		await finishCleanup([() => main?.close(), () => stopOwned(instance)]);
	}
});

test("an actual startup storage failure is retained and cleaned without adopting a forged marker", {
	skip: process.platform !== "darwin",
	timeout: 90000,
}, async (context) => {
	const rename = fs.rename;
	let instance, agent;
	try {
		fs.rename = async (source, target) => {
			await rename(source, target);
			if (!agent && target.endsWith("/instance.json")) {
				const state = JSON.parse(await fs.readFile(target, "utf8"));
				assert.equal(state.phase, "preparing");
				assert.equal(state.pid, null);
				agent = state.agentDir;
				await fs.mkdir(agent);
				await fs.writeFile(join(agent, ".percho-local-storage.json"), "{corrupted private fixture");
			}
		};
		syncBuiltinESMExports();
		instance = await start({ signal: context.signal });
		assert(agent);
		assert.equal(instance.ok, false);
		assert.match(instance.failure.message, /private storage initialization failed/i);
		assert.equal(instance.cleanup.completed, true);
		assert.equal((await status(instance.handle)).phase, "failed");
		assert.equal(
			JSON.parse(await fs.readFile(join(instance.directory, "instance.json"), "utf8")).phase,
			"failed",
		);
	} finally {
		fs.rename = rename;
		syncBuiltinESMExports();
		await finishCleanup([
			() => stopOwned(instance),
			async () => {
				if (agent) await fs.rm(join(agent, ".percho-local-storage.json"));
			},
		]);
	}
});

test("a real splash whose owned renderer is OS-suspended cannot count as ready", {
	skip: process.platform !== "darwin",
	timeout: 90000,
}, async () => {
	const NativeSocket = globalThis.WebSocket;
	let issued = false,
		suspended = false,
		instance,
		mainSocket,
		owner,
		fault;
	class FrozenSocket extends NativeSocket {
		constructor(...args) {
			super(...args);
			this.addEventListener("message", ({ data }) => {
				const message = JSON.parse(String(data));
				const value = message.result?.result?.value;
				if (value?.owner && value.appPath) {
					mainSocket = this;
					owner = value.owner;
				}
				if (
					message.id === 900001 &&
					value?.owner === owner &&
					Number.isInteger(value.rendererPid) &&
					value.rendererPid > 0
				) {
					try {
						process.kill(value.rendererPid, "SIGSTOP");
						suspended = true;
					} catch (error) {
						fault = error;
					}
				}
				if (!issued && value?.splash === true && value.ready === false) {
					issued = true;
					try {
						mainSocket.send(
							JSON.stringify({
								id: 900001,
								method: "Runtime.evaluate",
								params: {
									expression: `(()=>{const e=process.getBuiltinModule('module').createRequire(process.cwd()+'/package.json')('electron');const window=e.BrowserWindow.getAllWindows().find(w=>w.webContents.getURL()===${JSON.stringify(value.url)});return {owner:process.env.PERCHO_VERIFY_OWNER,rendererPid:window?.webContents.getOSProcessId()}})()`,
									returnByValue: true,
								},
							}),
						);
					} catch (error) {
						fault = error;
					}
				}
			});
		}
	}
	try {
		globalThis.WebSocket = FrozenSocket;
		instance = await start({ timeoutMs: 15000 });
		assert.equal(fault, undefined);
		assert(issued && suspended, "The real owned browser must identify the renderer of its existing splash");
		assert.equal(instance.ok, false);
		assert.match(instance.failure.message, /timed out/i);
		assert.equal(instance.page.splash, true);
		assert.equal(instance.page.ready, false);
		assert.equal(instance.cleanup.completed, true);
	} finally {
		globalThis.WebSocket = NativeSocket;
		if (instance) assert.equal((await stop(instance.handle)).cleanup.completed, true);
	}
});

test("real reloads crossing evaluation delivery or screenshot capture never retain the old passing result", {
	skip: process.platform !== "darwin",
	timeout: 120000,
}, async (context) => {
	const NativeSocket = globalThis.WebSocket;
	const evaluation = "({pass:document.documentElement.dataset.appReady==='true',title:document.title})";
	let instance, control;
	try {
		instance = await start({ signal: context.signal });
		assert.equal(instance.ok, true, JSON.stringify(instance.failure));
		for (const stage of ["evaluation", "screenshot"]) {
			({ client: control } = await openPage(instance.handle));
			await control.send("Page.enable");
			let intercepted = false,
				oldPass = false,
				reloading,
				fault;
			const reload = async () => {
				const before = (await control.send("Page.getFrameTree")).frameTree.frame.loaderId;
				let loaded = false;
				const off = control.on("Page.loadEventFired", () => {
					loaded = true;
				});
				try {
					await control.send("Page.reload");
					await wait("new document readiness", async () => {
						const current = (await control.send("Page.getFrameTree")).frameTree.frame.loaderId;
						return (
							loaded &&
							current !== before &&
							(await control.eval(
								"document.documentElement?.dataset.appReady==='true'&&!document.querySelector('#splash')",
							))
						);
					});
				} finally {
					off();
				}
			};
			class TimingSocket extends NativeSocket {
				wrappers = new Map();
				send(data) {
					const message = JSON.parse(String(data));
					if (message.method === "Runtime.evaluate" && message.params.expression === evaluation)
						this.evaluationId = message.id;
					if (stage === "screenshot" && message.method === "Page.captureScreenshot") {
						intercepted = true;
						reloading = reload().then(
							() => super.send(data),
							(error) => {
								fault = error;
								super.send(data);
							},
						);
						return;
					}
					return super.send(data);
				}
				addEventListener(type, listener, options) {
					if (type !== "message") return super.addEventListener(type, listener, options);
					const wrapped = (event) => {
						const message = JSON.parse(String(event.data));
						if (this.evaluationId !== undefined && message.id === this.evaluationId) {
							oldPass = message.result?.result?.value?.pass === true;
							if (stage === "evaluation") {
								intercepted = true;
								reloading ??= reload();
								reloading.then(
									() => listener.call(this, event),
									(error) => {
										fault = error;
										listener.call(this, event);
									},
								);
								return;
							}
						}
						listener.call(this, event);
					};
					this.wrappers.set(listener, wrapped);
					return super.addEventListener(type, wrapped, options);
				}
				removeEventListener(type, listener, options) {
					return super.removeEventListener(type, this.wrappers.get(listener) ?? listener, options);
				}
			}
			globalThis.WebSocket = TimingSocket;
			const result = await check(instance.handle, { expression: evaluation }, { signal: context.signal });
			globalThis.WebSocket = NativeSocket;
			await reloading;
			assert.equal(fault, undefined);
			assert(intercepted && oldPass, "Delay actual browser data rather than manufacturing a passing value");
			assert.equal(result.ok, false);
			assert.equal(result.business, "not-checked");
			const evidence = JSON.parse((await readEvidence(instance.handle, result.evidence)).text);
			if (stage === "evaluation") {
				assert.equal(result.phase, "document-changed");
				assert.equal(evidence.failure.code, "DOCUMENT_CHANGED");
				assert.notEqual(evidence.evaluation.loaderId, evidence.document.loaderId);
			} else {
				assert.equal(result.failedAt, "screenshot");
				assert.notEqual(evidence.document.loaderId, evidence.document.screenshotLoaderId);
			}
			assert.equal((await status(instance.handle)).phase, "ready");
			control.close();
			control = undefined;
		}
	} finally {
		globalThis.WebSocket = NativeSocket;
		control?.close();
		if (instance) assert.equal((await stop(instance.handle)).cleanup.completed, true);
	}
});

test("an OS-suspended owned main process is queryable as unresponsive and can still be stopped", {
	skip: process.platform !== "darwin",
	timeout: 90000,
}, async (context) => {
	let instance;
	try {
		instance = await start({ signal: context.signal });
		assert.equal(instance.ok, true, JSON.stringify(instance.failure));
		process.kill(instance.pid, "SIGSTOP");
		const current = await status(instance.handle);
		assert.equal(current.ok, false);
		assert.equal(current.phase, "unresponsive");
		assert.equal(current.page, undefined);
		assert.equal(current.identity, undefined);
		assert(
			current.remaining.some((resource) => resource.kind === "desktop" && resource.pid === instance.pid),
		);
		assert.equal((await stop(instance.handle)).cleanup.completed, true);
		assert.equal((await status(instance.handle)).phase, "stopped");
	} finally {
		if (instance) assert.equal((await stop(instance.handle)).cleanup.completed, true);
	}
});

test("native browser virtual-time pause retains a verified real splash until the startup deadline", {
	skip: process.platform !== "darwin",
	timeout: 90000,
}, async () => {
	const NativeSocket = globalThis.WebSocket;
	let mainSocket,
		owner,
		instance,
		postPause,
		issued = false,
		paused = false,
		observations = 0,
		pausing,
		fault;
	class ClockSocket extends NativeSocket {
		constructor(...args) {
			super(...args);
			this.addEventListener("message", ({ data }) => {
				const message = JSON.parse(String(data));
				const value = message.result?.result?.value;
				if (value?.owner && value.appPath) {
					mainSocket = this;
					owner = value.owner;
				}
				if (paused && value?.splash === true && value.ready === false) observations++;
				if (!issued && value?.splash === true && value.ready === false) {
					issued = true;
					const port = Number(new URL(mainSocket.url).port);
					const expectedOwner = owner;
					pausing = (async () => {
						// Own this control connection; startup's short-lived polling connection may close meanwhile.
						const control = await connect(port, {
							select: (target) => target.type === "node",
							timeoutMs: 3000,
						});
						try {
							assert(
								await control.eval(`process.env.PERCHO_VERIFY_OWNER===${JSON.stringify(expectedOwner)}`),
							);
							const result = await control.eval(
								`(async()=>{const e=process.getBuiltinModule('module').createRequire(process.cwd()+'/package.json')('electron');const window=e.BrowserWindow.getAllWindows().find(w=>w.webContents.getURL()===${JSON.stringify(value.url)});const protocol=window.webContents.debugger;protocol.attach('1.3');await protocol.sendCommand('Emulation.setVirtualTimePolicy',{policy:'pause'});const read=await protocol.sendCommand('Runtime.evaluate',{expression:"({splash:!!document.querySelector('#splash'),ready:document.documentElement.dataset.appReady==='true'})",returnByValue:true});return {owner:process.env.PERCHO_VERIFY_OWNER,page:read.result.value}})()`,
							);
							assert.equal(result.owner, expectedOwner);
							postPause = result.page;
							paused = postPause?.splash === true && postPause.ready === false;
						} finally {
							control.close();
						}
					})().catch((error) => {
						fault = error;
					});
				}
			});
		}
	}
	try {
		globalThis.WebSocket = ClockSocket;
		instance = await start({ timeoutMs: 15000 });
		await pausing;
		assert.equal(fault, undefined);
		assert(paused && observations > 1, "Read actual splash state after the real browser clock is paused");
		assert.deepEqual(postPause, { splash: true, ready: false });
		assert.equal(instance.ok, false);
		assert.match(instance.failure.message, /timed out/i);
		assert.equal(instance.page.splash, true);
		assert.equal(instance.page.ready, false);
		assert.equal(instance.cleanup.completed, true);
	} finally {
		globalThis.WebSocket = NativeSocket;
		await finishCleanup([
			async () => {
				if (pausing) await pausing;
			},
			() => stopOwned(instance),
		]);
	}
});

/** Native packaged-app smoke; all agent/profile writes stay in .local/tmp.
 * Usage: node scripts/check-local-storage-startup.mjs --app <absolute executable>
 * For a local build: --app <Electron executable> --host <absolute desktop directory>.
 * Requires a fresh production build/package; never starts the user's installed application.
 */
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs, promisify } from "node:util";
import { build } from "esbuild";
import { createWindowsTimeline } from "./ci/windows-timeline.mjs";
import { expectNativeAppQuit, expectNativeExit } from "./release/native-exit.mjs";
import { packagedSdkSmoke } from "./release/packaged-sdk-smoke.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const exec = promisify(execFile);
const { values } = parseArgs({
	options: {
		app: { type: "string" },
		host: { type: "string" },
		"packaged-sdk": { type: "boolean" },
	},
});
const executable = values.app;
const host = values.host;
const sdkCheck = values["packaged-sdk"];
assert.ok(!sdkCheck || !host, "SDK acceptance requires a packaged app, not a built DEV host");
if (host) {
	assert.ok(isAbsolute(host), "Pass the built host's absolute directory");
	assert.ok((await stat(join(host, "out/main/index.js"))).isFile());
}
assert.ok(executable && isAbsolute(executable), "Pass the packaged executable's absolute path");
assert.ok((await stat(executable)).isFile());
const evidence = join(root, ".local/tmp/local-storage-startup-check");
await mkdir(evidence, { recursive: true });
assert.equal(await realpath(evidence), evidence, "Evidence root cannot be a symlink");
const run = await mkdtemp(join(evidence, "native-"));
const timelinePath =
	sdkCheck && process.platform === "win32"
		? process.env.PERCHO_WINDOWS_TIMELINE || join(run, "windows-timeline.jsonl")
		: null;
if (timelinePath) assert.ok(isAbsolute(timelinePath), "Pass an absolute PERCHO_WINDOWS_TIMELINE path");
const helper = join(run, "private-directory.mjs");
await build({
	entryPoints: [join(root, "packages/backend/src/storage/private-directory.ts")],
	outfile: helper,
	bundle: true,
	platform: "node",
	format: "esm",
});
const { privateDirectory } = await import(pathToFileURL(helper).href);
const results = [];
const pause = () => new Promise((resolve) => setTimeout(resolve, 100));
async function wait(check, description, timeout = 45000) {
	const end = Date.now() + timeout;
	while (Date.now() < end) {
		if (await check()) return;
		await pause();
	}
	throw new Error(`Timed out: ${description}`);
}
async function unusedPort() {
	const server = createServer();
	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	const port = server.address().port;
	await new Promise((resolve) => server.close(resolve));
	return port;
}
async function connect(port, child) {
	let page;
	await wait(async () => {
		assert.ok(
			child.exitCode === null && child.signalCode === null,
			"Application exited before renderer connected",
		);
		try {
			const response = await fetch(`http://127.0.0.1:${port}/json`, {
				signal: AbortSignal.timeout(1000),
			});
			page = (await response.json()).find((p) => p.type === "page" && p.url.startsWith("file:"));
			return !!page;
		} catch {
			return false;
		}
	}, "native renderer");
	assert.equal(new URL(page.webSocketDebuggerUrl).origin, `ws://127.0.0.1:${port}`);
	const socket = new WebSocket(page.webSocketDebuggerUrl);
	await new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			socket.close();
			reject(new Error("Renderer CDP connection timed out"));
		}, 5000);
		socket.addEventListener(
			"open",
			() => {
				clearTimeout(timer);
				resolve();
			},
			{ once: true },
		);
		socket.addEventListener(
			"error",
			(error) => {
				clearTimeout(timer);
				reject(error);
			},
			{ once: true },
		);
	});
	let id = 0;
	const pending = new Map();
	socket.addEventListener("message", (event) => {
		const message = JSON.parse(event.data);
		const call = pending.get(message.id);
		if (!call) return;
		pending.delete(message.id);
		clearTimeout(call.timer);
		if (message.error) call.reject(new Error(JSON.stringify(message.error)));
		else call.resolve(message.result);
	});
	const send = (method, params = {}, sent) =>
		new Promise((resolve, reject) => {
			const key = ++id;
			const timer = setTimeout(() => {
				pending.delete(key);
				reject(new Error(`CDP timeout: ${method}`));
			}, 15000);
			pending.set(key, { resolve, reject, timer });
			try {
				assert.equal(socket.readyState, WebSocket.OPEN, "Renderer CDP is not open");
				socket.send(JSON.stringify({ id: key, method, params }));
				sent?.();
			} catch (error) {
				pending.delete(key);
				clearTimeout(timer);
				reject(error);
			}
		});
	const evaluate = async (expression, sent) => {
		const result = await send(
			"Runtime.evaluate",
			{ expression, awaitPromise: true, returnByValue: true },
			sent,
		);
		if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
		return result.result.value;
	};
	await send("Emulation.setFocusEmulationEnabled", { enabled: true });
	// TargetInfo can advertise the file URL before its initial navigation commits.
	// Capture timeOrigin/observe startup only in the real preload-backed document,
	// not the transient about:blank execution context. Do not wait for app-ready:
	// the setup/no-flash and no-subsequent-navigation assertions still apply.
	await wait(async () => {
		try {
			return await evaluate("location.protocol==='file:' && !!document.documentElement && !!window.pi");
		} catch (error) {
			if (/context.*destroyed|Cannot find context|navigated/i.test(String(error))) return false;
			throw error;
		}
	}, "initial application document");
	return {
		pageId: page.id,
		socket,
		evaluate,
		async click(selector, { exitsApp = false } = {}) {
			let point;
			await wait(async () => {
				point = await evaluate(`(async () => {
					if (document.readyState !== 'complete' || document.visibilityState !== 'visible') return null;
					const button = document.querySelector(${JSON.stringify(selector)});
					if (!button || button.disabled) return null;
					button.scrollIntoView({block:'nearest'});
					const before = button.getBoundingClientRect();
					await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
					const r = button.getBoundingClientRect();
					if (!button.isConnected || ['x','y','width','height'].some(k => before[k] !== r[k])) return null;
					const x = r.x+r.width/2, y = r.y+r.height/2;
					if (!r.width || !r.height || !button.contains(document.elementFromPoint(x,y))) return null;
					return {x,y};
				})()`);
				return !!point;
			}, "visible stable startup action");
			const dispatch = async () => {
				for (const type of ["mousePressed", "mouseReleased"]) {
					const delivered = send("Input.dispatchMouseEvent", {
						type,
						...point,
						button: "left",
						clickCount: 1,
					});
					// Quit can close CDP before release is acknowledged; native exit is the receipt.
					if (exitsApp && type === "mouseReleased") void delivered.catch(() => undefined);
					else await delivered;
				}
			};
			if (exitsApp) await expectNativeExit(child, dispatch);
			else await dispatch();
		},
		async close() {
			for (const call of pending.values()) {
				clearTimeout(call.timer);
				call.reject(new Error("CDP closed"));
			}
			pending.clear();
			socket.close();
		},
	};
}
async function stopOwnedApp(child, exited, { profile, tmp }) {
	let cleanupError;
	try {
		if (process.platform === "win32" && child.pid)
			await exec(
				join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe"),
				[
					"-NoLogo",
					"-NoProfile",
					"-NonInteractive",
					"-ExecutionPolicy",
					"Bypass",
					"-File",
					join(root, "scripts/fixtures/packaged-electron-cleanup.ps1"),
					"-TargetPid",
					String(child.pid),
					"-Executable",
					executable,
					"-Profile",
					profile,
					...(child.exitCode !== null || child.signalCode !== null ? ["-RootExited"] : []),
				],
				{
					windowsHide: true,
					// Cold PowerShell/CIM initialization is outside the SDK close-time measurement.
					timeout: 60000,
					maxBuffer: 65536,
					env: {
						SystemRoot: process.env.SystemRoot,
						PATH: process.env.PATH,
						TEMP: tmp,
						TMP: tmp,
					},
				},
			);
	} catch (error) {
		cleanupError = error;
	} finally {
		if (process.platform !== "win32" && child.pid && child.exitCode === null && child.signalCode === null)
			child.kill("SIGKILL");
	}
	if (cleanupError) {
		child.unref();
		throw cleanupError;
	}
	let timer;
	try {
		await Promise.race([
			exited,
			new Promise((_, reject) => {
				timer = setTimeout(() => reject(new Error("Owned Electron child did not exit")), 5000);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}
async function scenario(name, agent, action) {
	const timeline = timelinePath && createWindowsTimeline(timelinePath, name);
	return runScenario(name, agent, action, timeline);
}
async function runScenario(name, agent, action, timeline) {
	timeline?.record("startup", "requested", "isolated-runner");
	const port = await unusedPort();
	const privateRoot = join(run, `instance-${name}`);
	const profile = join(privateRoot, "profile");
	const paths = {
		agent,
		profile,
		home: join(privateRoot, "home"),
		tmp: join(privateRoot, "tmp"),
		project: join(privateRoot, "project"),
	};
	const env = { ...process.env, PERCHO_AGENT_DIR: agent, SHELL: "/usr/bin/false" };
	if (process.platform === "win32") await mkdir(paths.tmp, { recursive: true });
	if (sdkCheck) {
		for (const key of Object.keys(env)) {
			if (
				!/^(path|systemroot|windir|comspec|pathext|systemdrive|display|wayland_display|xauthority|ci)$/i.test(
					key,
				)
			)
				delete env[key];
		}
		const config = join(privateRoot, "config");
		const data = join(privateRoot, "data");
		const cache = join(privateRoot, "cache");
		for (const directory of [paths.home, paths.tmp, paths.project, profile, config, data, cache])
			await mkdir(directory, { recursive: true, mode: 0o700 });
		Object.assign(env, {
			PERCHO_AGENT_DIR: agent,
			PI_OFFLINE: "1",
			SHELL: "/usr/bin/false",
			HOME: paths.home,
			USERPROFILE: paths.home,
			TMPDIR: paths.tmp,
			TEMP: paths.tmp,
			TMP: paths.tmp,
			APPDATA: config,
			LOCALAPPDATA: data,
			XDG_CONFIG_HOME: config,
			XDG_DATA_HOME: data,
			XDG_CACHE_HOME: cache,
		});
	}
	const abnormal = name === "sdk-abnormal";
	const bounded = name === "sdk-bounded";
	const sdk =
		sdkCheck && (name === "fresh" || abnormal || bounded)
			? packagedSdkSmoke(
					paths,
					privateRoot,
					abnormal ? "abnormal" : bounded ? "bounded" : "resources",
					timeline,
				)
			: null;
	delete env.PI_CODING_AGENT_DIR;
	delete env.ELECTRON_RUN_AS_NODE;
	delete env.ELECTRON_RENDERER_URL;
	if (name === "legacy-env") {
		delete env.PERCHO_AGENT_DIR;
		env.PI_CODING_AGENT_DIR = agent;
	}
	const child = spawn(
		executable,
		[
			...(host ? [host] : []),
			"--inspect=0",
			`--user-data-dir=${profile}`,
			`--remote-debugging-port=${port}`,
			...(process.platform === "linux" && process.env.CI ? ["--no-sandbox"] : []),
		],
		{
			cwd: sdkCheck ? paths.project : root,
			env,
			stdio: ["ignore", "pipe", "pipe"],
		},
	);
	const expected = abnormal ? 79 : 0;
	let log = "",
		stderr = "",
		failure,
		cleanupError,
		beforeCleanupWritten = false,
		hostCleanup = false,
		stderrEvents = 0;
	let phase = "startup";
	let message = "Packaged application did not reach the expected startup view";
	const appendLog = (data) => {
		log = `${log}${data}`.slice(-1024 * 1024);
	};
	child.stdout.on("data", appendLog);
	child.stderr.on("data", (data) => {
		appendLog(data);
		if (timeline) {
			stderr = `${stderr}${data}`.slice(-8192);
			// Preserve early diagnostics even if the runner kills the process before finally.
			if (stderrEvents++ < 20) timeline.stderr(stderr, "native-stderr");
		}
	});
	const interrupt = (signal) => {
		failure ??= new Error(`Interrupted by ${signal}`);
		timeline?.fail(phase, "isolated-runner", `Acceptance interrupted by ${signal}`);
		if (process.platform !== "win32" && child.pid && child.exitCode === null && child.signalCode === null)
			child.kill("SIGKILL");
	};
	process.on("SIGINT", interrupt);
	process.on("SIGTERM", interrupt);
	const exited = new Promise((resolve) => {
		child.once("spawn", () => timeline?.record("host-spawn", "observed", "native-child", { pid: child.pid }));
		child.once("error", (error) => {
			failure ??= error;
			timeline?.fail(phase, "native-child", "Could not start or observe the owned application process");
			resolve();
		});
		child.once("exit", (actual, signal) => {
			timeline?.record(hostCleanup ? "host-exit-during-cleanup" : "host-exit", "observed", "native-child", {
				expected,
				actual,
				signal,
			});
			resolve();
		});
	});
	async function beforeCleanup() {
		if (!timeline || beforeCleanupWritten) return;
		beforeCleanupWritten = true;
		timeline.stderr(stderr, "native-stderr");
		if (child.exitCode === null && child.signalCode === null)
			timeline.record("host-exit", "unknown", "native-child", { expected });
		const fixtureStates = await sdk?.beforeCleanup();
		const host =
			child.exitCode !== null || child.signalCode !== null ? "exited" : child.pid ? "not-exited" : "unknown";
		timeline.record("before-cleanup", "observed", "native-child-and-identity-probe", {
			host,
			...fixtureStates,
		});
	}
	async function cleanup(source, action) {
		try {
			await action();
		} catch (error) {
			cleanupError ??= error;
			timeline?.cleanupFailure(source, `Could not complete or verify ${source} cleanup`);
		}
	}
	let fixtureCleaned = false;
	async function cleanupFixture() {
		if (fixtureCleaned) return;
		fixtureCleaned = true;
		await cleanup("MCP fixture", () => sdk?.cleanup());
	}
	let ui;
	try {
		ui = await connect(port, child);
		const timeOrigin = await ui.evaluate(`(() => {
			window.__startupSmoke = { setupSeen: !!document.querySelector('.startup-layout') };
			const observer = new MutationObserver(() => {
				if (document.querySelector('.startup-layout')) window.__startupSmoke.setupSeen = true;
			});
			observer.observe(document, { childList: true, subtree: true });
			return performance.timeOrigin;
		})()`);
		const expectsSetup = action === "adopt" || name === "legacy-env";
		await wait(
			() =>
				ui.evaluate(
					expectsSetup
						? "!!window.pi && document.documentElement?.dataset.startupView==='setup' && !!document.querySelector('.startup-layout')"
						: "!!window.pi && document.documentElement?.dataset.appReady==='true' && !document.getElementById('splash')",
				),
			expectsSetup ? "interactive storage setup" : "interactive workbench",
		);
		timeline?.record("startup-ready", "observed", "renderer-cdp");
		phase = "startup-assertions";
		message = "Packaged application did not meet the startup assertions";
		if (name === "legacy-env") {
			await wait(
				() =>
					ui.evaluate(
						"window.pi.storageStartupGet().then(s => s.phase==='error' && s.error.includes('PERCHO_LEGACY_AGENT_ENV') && !!document.querySelector('main.startup-layout[data-phase=error]'))",
					),
				"legacy override rejection",
			);
			await assert.rejects(stat(agent), { code: "ENOENT" });
			phase = "host-exit";
			message = "Native application exit after startup rejection was not confirmed";
			timeline?.record("host-exit", "requested", "renderer-action", { expected });
			await ui.click(".startup-footer > div:first-child button", { exitsApp: true });
		} else {
			if (action === "adopt") {
				await wait(
					() => ui.evaluate("window.pi.storageStartupGet().then(s => s.phase==='existing')"),
					"adoption choice",
				);
				await assert.rejects(stat(join(agent, ".percho-local-storage.json")), { code: "ENOENT" });
				assert.equal(
					await ui.evaluate("window.pi.getAppInfo().then(()=>false,()=>true)"),
					true,
					"Normal IPC must not start before adoption",
				);
				await ui.click("main[data-phase='existing'] .startup-footer > div:last-child button");
			}
			await wait(
				() =>
					ui.evaluate(
						"document.documentElement?.dataset.appReady==='true' && !document.getElementById('splash') && !document.querySelector('.startup-layout')",
					),
				"normal workbench",
			);
			assert.equal(await ui.evaluate("performance.timeOrigin"), timeOrigin, "Startup must not navigate");
			const pages = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).filter(
				(page) => page.type === "page" && page.url.startsWith("file:"),
			);
			assert.equal(pages.length, 1, "Startup must keep a single window");
			assert.equal(pages[0].id, ui.pageId, "Workbench must reuse the setup page");
			if (action !== "adopt")
				assert.equal(await ui.evaluate("window.__startupSmoke.setupSeen"), false, "Unexpected setup page");
			const record = JSON.parse(await readFile(join(agent, ".percho-local-storage.json"), "utf8"));
			assert.equal(record.kind, action === "adopt" ? "adopt" : "empty");
			await privateDirectory(agent, false);
			assert.ok(await ui.evaluate("window.pi.getAppInfo().then(info => !!info.version)"));
			assert.equal(
				await ui.evaluate("!!document.querySelector('.sidebar.is-collapsed')"),
				true,
				"Sidebar must start collapsed, including after restart",
			);
			if (name === "fresh") {
				await ui.click("[data-sidebar-toggle]");
				await wait(
					() => ui.evaluate("!!document.querySelector('.sidebar:not(.is-collapsed)')"),
					"manual sidebar expansion",
				);
				// Reproduce an old saved preference; restart must ignore it as well as the current open UI.
				await ui.evaluate("window.pi.saveUiState({state:{sidebarCollapsed:false}}).then(()=>true)");
			}
			timeline?.record("startup-assertions", "observed", "renderer-cdp");
			phase = "sdk-smoke";
			message = "Packaged SDK acceptance did not complete";
			const sdkResult = sdk ? await sdk.run(child, log, ui) : undefined;
			if (bounded) {
				phase = "sdk-close-stderr";
				message = "Application logged an MCP session shutdown failure";
				assert.doesNotMatch(
					log,
					/session_shutdown (?:派发失败|failed)/,
					"App must not swallow an MCP shutdown error",
				);
				await beforeCleanup();
				await cleanupFixture();
				if (cleanupError) throw cleanupError;
			}
			if (!abnormal) {
				phase = "host-exit";
				message = "Normal native application exit was not confirmed";
				await ui.close();
				ui = undefined;
				await expectNativeAppQuit(child, log, timeline);
			}
			results.push({
				sdk: sdkResult,
				name,
				recordId: record.id,
				kind: record.kind,
				singlePage: true,
				sidebarStartsCollapsed: true,
			});
		}
		if (failure) throw failure;
		if (name === "legacy-env") results.push({ name, rejectedBeforeMkdir: true });
	} catch (error) {
		failure ??= error;
		if (error !== cleanupError) timeline?.fail(phase, "isolated-runner", message);
	} finally {
		await cleanup("pre-cleanup evidence", beforeCleanup);
		await cleanup("renderer debugger", () => ui?.close());
		hostCleanup = true;
		timeline?.record("cleanup", "requested", "owned-electron-cleanup");
		await cleanup("Electron process", async () => {
			await stopOwnedApp(child, exited, paths);
			timeline?.record("after-cleanup", "observed", "owned-electron-cleanup", {
				host: child.pid ? "exited" : "unknown",
			});
		});
		await cleanupFixture();
		process.off("SIGINT", interrupt);
		process.off("SIGTERM", interrupt);
		child.stdout.destroy();
		child.stderr.destroy();
		await cleanup("private log", () => writeFile(join(run, `${name}.log`), log));
		timeline?.stderr(stderr, "native-stderr");
		if (!failure && !cleanupError) timeline?.record("scenario-complete", "observed", "isolated-runner");
		await cleanup("Windows acceptance evidence", () => timeline?.assertWritten());
	}
	if (failure) throw failure;
	if (cleanupError) throw cleanupError;
}
try {
	const adopted = join(run, "agent-采用");
	await mkdir(adopted, { mode: 0o700 });
	await privateDirectory(adopted, true);
	await writeFile(join(adopted, "sentinel"), "must survive adoption");
	await scenario("adopt", adopted, "adopt");
	assert.equal(await readFile(join(adopted, "sentinel"), "utf8"), "must survive adoption");
	const fresh = join(run, "agent-new");
	await scenario("fresh", fresh, "empty");
	await scenario("restart", fresh, "empty");
	assert.equal(
		results.find((r) => r.name === "fresh").recordId,
		results.find((r) => r.name === "restart").recordId,
	);
	await scenario("legacy-env", join(run, "must-not-be-created"));
	if (sdkCheck && process.platform === "win32") {
		await scenario("sdk-bounded", join(run, "agent-bounded"), "empty");
		await scenario("sdk-abnormal", join(run, "agent-abnormal"), "empty");
	}
	await writeFile(
		join(run, "result.json"),
		`${JSON.stringify({ passed: true, platform: process.platform, mode: host ? "built-host" : "packaged", results }, null, 2)}\n`,
	);
	console.log(
		JSON.stringify({
			passed: true,
			platform: process.platform,
			mode: host ? "built-host" : "packaged",
			results,
			evidence: run,
		}),
	);
} catch (error) {
	await writeFile(join(run, "failure.txt"), String(error.stack ?? error));
	throw error;
}

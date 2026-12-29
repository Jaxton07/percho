import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cp, mkdir, open, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { desktopShellBundle, prepareDesktopShell } from "../desktop-shell.mjs";
import { retireMacApplication } from "../macos-app-cleanup.mjs";
import { cleanOwnedGroup } from "../performance/process.mjs";
import { connect } from "../session-rendering-cdp.mjs";
import {
	defaultRepo,
	freezeOutput,
	outputDigest,
	pageUrl,
	validateMode,
	verificationBase,
	withOutputLock,
} from "./artifacts.mjs";
import { diagnosticUrl } from "./diagnostic-url.mjs";
import { privateEnvironment } from "./environment.mjs";
import { availablePort } from "./ports.mjs";
import { readPreparation } from "./prepare.mjs";

const execAsync = promisify(execFile);
const exec = (command, args, options) => execAsync(command, args, { timeout: 3000, ...options });
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

async function save(state) {
	const file = join(state.directory, "instance.json");
	const temporary = `${file}.${randomUUID()}.tmp`;
	await writeFile(temporary, JSON.stringify(state, null, 2), { mode: 0o600, flag: "wx" });
	await rename(temporary, file);
}
async function load(handle, repo) {
	assert.match(handle ?? "", /^[a-f0-9-]{36}$/, "Unknown instance handle");
	const directory = join(verificationBase(repo), handle);
	assert.equal(await realpath(directory), directory, "Instance directory changed ownership");
	const state = JSON.parse(await readFile(join(directory, "instance.json"), "utf8"));
	assert.equal(state.handle, handle);
	assert.equal(state.directory, directory);
	assert.equal(state.host, join(directory, "host"));
	assert.equal(state.agentDir, join(directory, "agent"));
	assert.equal(state.userDataDir, join(directory, "user-data-dev"));
	return state;
}

async function processes(state, service = false) {
	const target = service ? state.server : state;
	const { stdout } = await exec("/bin/ps", ["-axo", "pid=,pgid=,stat=,command="], {
		maxBuffer: 4 * 1024 * 1024,
	});
	const members = stdout
		.trim()
		.split("\n")
		.map((line) => {
			const [, pid, group, stat, command] = line.match(/^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/) ?? [];
			return { pid: Number(pid), group: Number(group), stat, command };
		})
		.filter((p) => p.group === target.pid && !p.stat.startsWith("Z"));
	const leader = members.find((p) => p.pid === target.pid);
	if (leader) {
		assert(
			service
				? leader.command ===
						`${process.execPath} ${resolve(import.meta.dirname, "dev-server.mjs")} ${state.repo} ${state.directory} ${state.handle}`
				: leader.command.startsWith(`${state.executable} ${state.host} `) &&
						leader.command.includes(`--user-data-dir=${join(state.directory, "user-data")}`),
			"Process group changed ownership; refusing control",
		);
		if (target.processStart) {
			const { stdout } = await exec("/bin/ps", ["-p", String(target.pid), "-o", "lstart="], {
				timeout: 3000,
			});
			assert.equal(stdout.trim(), target.processStart, "Process birth changed; refusing control");
		}
	} else
		for (const member of members) {
			assert(
				member.command.includes(`${state.directory}/`),
				"Orphan process group cannot be verified; refusing control",
			);
		}
	return members;
}
async function listener(port, pid) {
	const { stdout } = await exec("lsof", ["-t", "-nP", `-iTCP:${port}`, "-sTCP:LISTEN"]);
	assert.deepEqual(
		[...new Set(stdout.trim().split(/\s+/).map(Number))],
		[pid],
		"Debug port changed ownership",
	);
}

const electron =
	"process.getBuiltinModule('module').createRequire(process.cwd()+'/package.json')('electron')";
async function mainConnection(state) {
	assert(
		(await processes(state)).some((p) => p.pid === state.pid),
		"Instance is no longer running",
	);
	await listener(state.inspectPort, state.pid);
	const client = await connect(state.inspectPort, { select: (t) => t.type === "node", timeoutMs: 3000 });
	try {
		const identity = await client.eval(`(()=>{const e=${electron};return {
			pid:process.pid,owner:process.env.PERCHO_VERIFY_OWNER,agentDir:process.env.PI_CODING_AGENT_DIR,
			userData:e.app.getPath('userData'),appPath:e.app.getAppPath(),exe:e.app.getPath('exe'),argv:process.argv,
			rendererUrl:process.env.ELECTRON_RENDERER_URL??null
		}})()`);
		assert.equal(identity.pid, state.pid);
		assert.equal(identity.owner, state.handle);
		assert.equal(identity.appPath, state.host);
		assert.equal(identity.exe, state.executable);
		assert.equal(identity.agentDir, state.agentDir);
		assert.equal(identity.userData, state.userDataDir);
		assert.equal(identity.rendererUrl, state.mode === "development" ? pageUrl(state) : null);
		assert(identity.argv.includes(`--user-data-dir=${join(state.directory, "user-data")}`));
		return { client, identity };
	} catch (error) {
		client.close();
		throw error;
	}
}

async function pageConnection(state) {
	if (state.mode === "development") {
		assert(
			(await processes(state, true)).some((p) => p.pid === state.server.pid),
			"Development server exited",
		);
		await listener(state.server.port, state.server.pid);
	}
	await listener(state.cdpPort, state.pid);
	const url = pageUrl(state);
	const client = await connect(state.cdpPort, {
		select: (t) => t.type === "page" && t.url.split(/[?#]/)[0] === url,
		timeoutMs: 3000,
	});
	try {
		const page = await client.eval(`({url:location.href,
			ready:document.documentElement?.dataset.appReady==='true',splash:!!document.querySelector('#splash')})`);
		if (page.url === "about:blank" && !page.ready && !page.splash)
			throw Object.assign(new Error("Owned page document is still loading"), { code: "DOCUMENT_LOADING" });
		assert(page.url.split(/[?#]/)[0] === url, "Page changed ownership");
		return { client, page: { ...page, ...diagnosticUrl(page.url) } };
	} catch (error) {
		client.close();
		throw error;
	}
}

async function startDevelopmentServer(state, env, signal) {
	signal.throwIfAborted();
	const log = await open(join(state.directory, "development.log"), "wx", 0o600);
	let child;
	try {
		child = spawn(
			process.execPath,
			[resolve(import.meta.dirname, "dev-server.mjs"), state.repo, state.directory, state.handle],
			{
				cwd: join(state.directory, "project"),
				env,
				detached: true,
				stdio: ["ignore", log.fd, log.fd, "ipc"],
			},
		);
		state.server = { pid: child.pid };
		const message = await new Promise((resolveMessage, reject) => {
			const finish = (error, value) => {
				child.off("message", onMessage);
				child.off("error", onError);
				child.off("exit", onExit);
				signal.removeEventListener("abort", onAbort);
				error ? reject(error) : resolveMessage(value);
			};
			const onMessage = (value) => finish(null, value);
			const onError = (error) => finish(error);
			const onExit = (code) => finish(new Error(`Development server exited (${code}); see development.log`));
			const onAbort = () => finish(signal.reason);
			child.once("message", onMessage);
			child.once("error", onError);
			child.once("exit", onExit);
			signal.addEventListener("abort", onAbort, { once: true });
			if (signal.aborted) onAbort();
		});
		assert(
			Number.isInteger(message.port) && message.port > 0 && message.port < 65536,
			"Invalid development port",
		);
		state.server.port = message.port;
		state.server.processStart = (
			await exec("/bin/ps", ["-p", String(child.pid), "-o", "lstart="])
		).stdout.trim();
		await listener(message.port, child.pid);
	} finally {
		if (child?.connected) child.disconnect();
		child?.unref();
		await log.close();
	}
}

export async function start({
	repo = defaultRepo,
	mode = "production-file",
	preparation,
	timeoutMs = 90000,
	signal,
} = {}) {
	assert.equal(process.platform, "darwin", "Private desktop verification currently supports macOS only");
	validateMode(mode);
	repo = await realpath(repo);
	assert(mode !== "development" || preparation, "Development mode requires successful preparation");
	const prepared = preparation ? await readPreparation(preparation, { repo }) : undefined;
	if (prepared) {
		assert(prepared.ok && prepared.phase === "prepared", "Start requires successful preparation");
		assert.equal(prepared.mode, mode, "Preparation mode mismatch");
	}
	assert(Number.isInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 120000, "Invalid startup timeout");
	const handle = randomUUID();
	const directory = join(verificationBase(repo), handle);
	await mkdir(directory, { recursive: true, mode: 0o700 });
	assert.equal(await realpath(directory), directory);
	const state = {
		version: 1,
		handle,
		directory,
		mode,
		repo,
		phase: "preparing",
		ok: false,
		business: "not-checked",
		host: join(directory, "host"),
		agentDir: join(directory, "agent"),
		userDataDir: join(directory, "user-data-dev"),
		cleanup: { completed: false },
		evidence: { directory },
		pid: null,
	};
	await save(state);
	const deadline = new AbortController();
	const timer = setTimeout(() => deadline.abort(new Error("Desktop startup timed out")), timeoutMs);
	const deadlineSignal = signal ? AbortSignal.any([deadline.signal, signal]) : deadline.signal;
	let child;
	try {
		deadlineSignal.throwIfAborted();
		if (prepared) {
			assert.equal(await outputDigest(prepared.host), prepared.build.sha256, "Prepared output changed");
			await cp(prepared.host, state.host, { recursive: true });
			assert.equal(
				await outputDigest(state.host),
				prepared.build.sha256,
				"Prepared output changed while copying",
			);
			state.build = prepared.build;
		} else state.build = await withOutputLock(repo, () => freezeOutput(repo, state.host));
		await writeFile(
			join(state.host, "package.json"),
			JSON.stringify({
				name: "percho-verification",
				version: "0.0.0",
				type: "module",
				main: "out/main/index.js",
			}),
		);
		await symlink(join(repo, "packages/desktop/node_modules"), join(state.host, "node_modules"), "dir");
		const env = await privateEnvironment(directory);
		for (const name of ["project", "shell"]) await mkdir(join(directory, name), { mode: 0o700 });
		// Do not seed storage markers: the real startup controller initializes this absent agent root.
		Object.assign(state, await prepareDesktopShell(join(directory, "shell"), { signal: deadlineSignal }));
		Object.assign(env, {
			PERCHO_AGENT_DIR: state.agentDir,
			PERCHO_VERIFY_OWNER: handle,
		});
		if (mode === "development") {
			state.phase = "development-server";
			await startDevelopmentServer(state, env, deadlineSignal);
			env.ELECTRON_RENDERER_URL = pageUrl(state);
			await save(state);
		}
		state.cdpPort = await availablePort();
		do {
			state.inspectPort = await availablePort();
		} while (state.inspectPort === state.cdpPort);
		const log = await open(join(directory, "desktop.log"), "wx", 0o600);
		try {
			child = spawn(
				state.executable,
				[
					state.host,
					`--remote-debugging-port=${state.cdpPort}`,
					`--inspect=${state.inspectPort}`,
					`--user-data-dir=${join(directory, "user-data")}`,
				],
				{
					cwd: join(directory, "project"),
					env,
					detached: true,
					stdio: ["ignore", log.fd, log.fd],
				},
			);
			await new Promise((r, j) => {
				child.once("spawn", r);
				child.once("error", j);
			});
		} finally {
			await log.close();
		}
		state.pid = child.pid;
		const birth = await exec("/bin/ps", ["-p", String(state.pid), "-o", "lstart="], { timeout: 3000 });
		state.processStart = birth.stdout.trim();
		child.unref();
		state.phase = "process";
		await save(state);
		// Poll actual startup facts; delay only paces retries and never establishes readiness.
		for (;;) {
			deadlineSignal.throwIfAborted();
			assert(child.exitCode === null && child.signalCode === null, "Desktop exited during startup");
			let main, renderer;
			try {
				main = await mainConnection(state);
				state.identity = main.identity;
				state.phase = "backend";
				renderer = await pageConnection(state);
				state.page = renderer.page;
				state.phase = "renderer";
				const storage = await renderer.client.eval("window.pi?.storageStartupGet()");
				if (storage) {
					assert.equal(storage.target, state.agentDir, "Backend selected an unexpected agent directory");
					if (storage.phase === "error")
						throw Object.assign(new Error("Private storage initialization failed"), { fatal: true });
				}
				deadlineSignal.throwIfAborted();
				if (state.page.ready && !state.page.splash) break;
			} catch (error) {
				if (error.fatal || /ownership|unexpected agent/.test(error.message)) throw error;
				state.diagnostic = error.message;
			} finally {
				main?.client.close();
				renderer?.client.close();
			}
			await save(state);
			await pause(100);
		}
		state.ok = true;
		state.phase = "ready";
		delete state.diagnostic;
		deadlineSignal.throwIfAborted();
		await save(state);
		deadlineSignal.throwIfAborted();
		return state;
	} catch (error) {
		state.ok = false;
		state.failure = { phase: state.phase, message: error.message, code: error.code };
		await cleanup(state);
		state.phase = "failed";
		await save(state);
		return state;
	} finally {
		clearTimeout(timer);
	}
}

async function cleanup(state) {
	const errors = [];
	try {
		if (state.pid && (await processes(state)).length) await cleanOwnedGroup({ pid: state.pid });
	} catch (error) {
		errors.push(error.message);
	}
	try {
		if (state.server?.pid && (await processes(state, true)).length) await cleanOwnedGroup(state.server);
	} catch (error) {
		errors.push(error.message);
	}
	if (!errors.length) {
		try {
			assert.equal(await realpath(state.directory), state.directory);
			// A partial launch may not have created the bundle. Never retire an app
			// through a replaced shell directory or a symlink to another instance.
			const bundle = desktopShellBundle(join(state.directory, "shell"));
			const actual = await realpath(bundle).catch((error) => {
				if (error.code !== "ENOENT") throw error;
			});
			if (actual) {
				assert.equal(actual, bundle, "Application directory changed ownership");
				await retireMacApplication(bundle, { remove: true });
			}
			// Only remove known disposable roots. Keep logs, state and evidence,
			// and never follow paths from the stored launch environment.
			for (const name of [
				"shell",
				"project",
				"host",
				"cache",
				"user-data-dev",
				"user-data",
				"agent",
				"home",
				"config",
				"data",
				"tmp",
			]) {
				await rm(join(state.directory, name), { recursive: true, force: true, maxRetries: 3 });
			}
		} catch (error) {
			errors.push(error.message);
		}
	}
	state.cleanup = { completed: errors.length === 0, errors };
	return state;
}

export async function status(handle, { repo = defaultRepo } = {}) {
	const state = await load(handle, await realpath(repo));
	const desktop = state.pid ? await processes(state) : [];
	const service = state.server?.pid ? await processes(state, true) : [];
	const desktopRunning = desktop.some((process) => process.pid === state.pid);
	const serverRunning = service.some((process) => process.pid === state.server.pid);
	const remaining = [
		...desktop.map(({ pid }) => ({ kind: "desktop", pid })),
		...service.map(({ pid }) => ({ kind: "development-server", pid })),
	];
	if (
		(!desktopRunning && remaining.length) ||
		(state.mode === "development" && desktopRunning && !serverRunning)
	)
		return { ...state, ok: false, phase: "partial", remaining, page: undefined, identity: undefined };
	if (!desktopRunning)
		return state.pid
			? {
					...state,
					phase: state.phase === "failed" ? "failed" : "stopped",
					page: undefined,
					identity: undefined,
				}
			: state;
	let main;
	try {
		main = await mainConnection(state);
	} catch (error) {
		if (error.code !== "CDP_TIMEOUT" && error.name !== "TimeoutError") throw error;
		return {
			...state,
			ok: false,
			phase: "unresponsive",
			remaining,
			page: undefined,
			identity: undefined,
			failure: { phase: "backend", code: "CDP_TIMEOUT", message: "Owned main inspector is unresponsive" },
		};
	}
	let renderer;
	try {
		renderer = await pageConnection(state);
		return {
			...state,
			identity: main.identity,
			page: renderer.page,
			phase: renderer.page.ready && !renderer.page.splash ? "ready" : "renderer",
		};
	} catch (error) {
		if (/ownership|birth|refusing control/i.test(error.message)) throw error;
		return {
			...state,
			ok: false,
			phase: "page-error",
			identity: main.identity,
			page: undefined,
			remaining,
			failure: {
				phase: "renderer",
				code: error.code === "CDP_TIMEOUT" ? "CDP_TIMEOUT" : "PAGE_UNAVAILABLE",
				message: "Owned renderer is unavailable or on another document",
			},
		};
	} finally {
		renderer?.client.close();
		main.client.close();
	}
}

export async function readInstance(handle, { repo = defaultRepo } = {}) {
	return load(handle, await realpath(repo));
}

/** Only returns a connection after rechecking OS, main, storage and exact page ownership. */
export async function openPage(handle, options) {
	const state = await readInstance(handle, options);
	const main = await mainConnection(state);
	try {
		return { state, identity: main.identity, ...(await pageConnection(state)) };
	} finally {
		main.client.close();
	}
}

export async function stop(handle, { repo = defaultRepo } = {}) {
	const state = await load(handle, await realpath(repo));
	// OS process birth, exact launch command and private paths remain verifiable when main is hung.
	await cleanup(state);
	state.ok = state.cleanup.completed;
	state.phase = state.cleanup.completed ? "stopped" : "cleanup-failed";
	await save(state);
	return state;
}

import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	cp,
	lstat,
	mkdir,
	open,
	readdir,
	readFile,
	realpath,
	rename,
	symlink,
	writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { desktopShellBundle, prepareDesktopShell } from "../desktop-shell.mjs";
import { retireMacApplication } from "../macos-app-cleanup.mjs";
import { cleanOwnedGroup } from "../performance/process.mjs";
import { connect } from "../session-rendering-cdp.mjs";
import { diagnosticUrl } from "./diagnostic-url.mjs";

const execAsync = promisify(execFile);
const exec = (command, args, options) => execAsync(command, args, { timeout: 3000, ...options });
const defaultRepo = resolve(import.meta.dirname, "../..");
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const base = (repo) => join(repo, ".local/tmp/desktop-verification");

async function save(state) {
	const file = join(state.directory, "instance.json");
	await writeFile(`${file}.tmp`, JSON.stringify(state, null, 2), { mode: 0o600 });
	await rename(`${file}.tmp`, file);
}
async function load(handle, repo) {
	assert.match(handle ?? "", /^[a-f0-9-]{36}$/, "Unknown instance handle");
	const directory = join(base(repo), handle);
	assert.equal(await realpath(directory), directory, "Instance directory changed ownership");
	const state = JSON.parse(await readFile(join(directory, "instance.json"), "utf8"));
	assert.equal(state.handle, handle);
	assert.equal(state.directory, directory);
	assert.equal(state.host, join(directory, "host"));
	assert.equal(state.agentDir, join(directory, "agent"));
	assert.equal(state.userDataDir, join(directory, "user-data-dev"));
	return state;
}

async function availablePort() {
	const server = createServer();
	return new Promise((resolvePort, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address();
			server.close(() => resolvePort(port));
		});
	});
}

async function processes(state) {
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
		.filter((p) => p.group === state.pid && !p.stat.startsWith("Z"));
	const leader = members.find((p) => p.pid === state.pid);
	if (leader) {
		assert(
			leader.command.startsWith(`${state.executable} ${state.host} `) &&
				leader.command.includes(`--user-data-dir=${join(state.directory, "user-data")}`),
			"Process group changed ownership; refusing control",
		);
		if (state.processStart) {
			const { stdout } = await exec("/bin/ps", ["-p", String(state.pid), "-o", "lstart="], { timeout: 3000 });
			assert.equal(stdout.trim(), state.processStart, "Process birth changed; refusing control");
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
			userData:e.app.getPath('userData'),appPath:e.app.getAppPath(),exe:e.app.getPath('exe'),argv:process.argv
		}})()`);
		assert.equal(identity.pid, state.pid);
		assert.equal(identity.owner, state.handle);
		assert.equal(identity.appPath, state.host);
		assert.equal(identity.exe, state.executable);
		assert.equal(identity.agentDir, state.agentDir);
		assert.equal(identity.userData, state.userDataDir);
		assert(identity.argv.includes(`--user-data-dir=${join(state.directory, "user-data")}`));
		return { client, identity };
	} catch (error) {
		client.close();
		throw error;
	}
}

async function pageConnection(state) {
	await listener(state.cdpPort, state.pid);
	const url = pathToFileURL(join(state.host, "out/renderer/index.html")).href;
	const client = await connect(state.cdpPort, {
		select: (t) => t.type === "page" && t.url.split(/[?#]/)[0] === url,
		timeoutMs: 3000,
	});
	try {
		const page = await client.eval(`({url:location.href,
			ready:document.documentElement?.dataset.appReady==='true',splash:!!document.querySelector('#splash')})`);
		assert.equal(page.url.split(/[?#]/)[0], url, "Page changed ownership");
		return { client, page: { ...page, ...diagnosticUrl(page.url) } };
	} catch (error) {
		client.close();
		throw error;
	}
}

async function hashTree(directory, hash = createHash("sha256"), prefix = "") {
	for (const name of (await readdir(directory)).sort()) {
		const path = join(directory, name);
		const stat = await lstat(path);
		assert(!stat.isSymbolicLink(), "Built output must not contain symlinks");
		if (stat.isDirectory()) await hashTree(path, hash, `${prefix}${name}/`);
		else {
			hash.update(`${prefix}${name}\0`);
			hash.update(await readFile(path));
		}
	}
	return hash;
}

export async function start({ repo = defaultRepo, timeoutMs = 90000, signal } = {}) {
	assert.equal(process.platform, "darwin", "Private desktop verification currently supports macOS only");
	repo = await realpath(repo);
	assert(Number.isInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 120000, "Invalid startup timeout");
	const handle = randomUUID();
	const directory = join(base(repo), handle);
	await mkdir(directory, { recursive: true, mode: 0o700 });
	assert.equal(await realpath(directory), directory);
	const state = {
		version: 1,
		handle,
		directory,
		mode: "production-file",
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
		const output = join(repo, "packages/desktop/out");
		await Promise.all(
			["main/index.js", "preload/index.cjs", "renderer/index.html"].map((file) =>
				readFile(join(output, file)),
			),
		).catch((error) => {
			if (error.code === "ENOENT")
				throw new Error("Missing built output; run npm run build explicitly before starting");
			throw error;
		});
		const before = (await hashTree(output)).digest("hex");
		await mkdir(state.host);
		for (const part of ["out", "build", "resources"])
			await cp(join(repo, "packages/desktop", part), join(state.host, part), { recursive: true });
		const sha256 = (await hashTree(join(state.host, "out"))).digest("hex");
		assert.equal(sha256, before, "Built output changed while freezing; prepare again");
		state.build = {
			sha256,
			sourceCommit: null,
			source: output,
			note: "Frozen existing output; source revision not attested",
		};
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
		for (const name of ["home", "tmp", "config", "cache", "data", "project", "shell"])
			await mkdir(join(directory, name), { mode: 0o700 });
		// Do not seed storage markers: the real startup controller initializes this absent agent root.
		Object.assign(state, await prepareDesktopShell(join(directory, "shell"), { signal: deadlineSignal }));
		state.cdpPort = await availablePort();
		do {
			state.inspectPort = await availablePort();
		} while (state.inspectPort === state.cdpPort);
		const env = Object.fromEntries(
			["PATH", "LANG", "LC_ALL", "LC_CTYPE"].filter((k) => process.env[k]).map((k) => [k, process.env[k]]),
		);
		Object.assign(env, {
			HOME: join(directory, "home"),
			TMPDIR: join(directory, "tmp"),
			TMP: join(directory, "tmp"),
			TEMP: join(directory, "tmp"),
			XDG_CONFIG_HOME: join(directory, "config"),
			XDG_CACHE_HOME: join(directory, "cache"),
			XDG_DATA_HOME: join(directory, "data"),
			PERCHO_AGENT_DIR: state.agentDir,
			PERCHO_VERIFY_OWNER: handle,
		});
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
		state.failure = { phase: state.phase, message: error.message };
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
	if (!errors.length) {
		try {
			// Preparation can fail before the shell descriptor has been returned.
			await retireMacApplication(desktopShellBundle(join(state.directory, "shell")), { remove: true });
		} catch (error) {
			errors.push(error.message);
		}
	}
	state.cleanup = { completed: errors.length === 0, errors };
	return state;
}

export async function status(handle, { repo = defaultRepo } = {}) {
	const state = await load(handle, await realpath(repo));
	if (!state.pid) return state;
	if (!(await processes(state)).length)
		return { ...state, phase: state.phase === "failed" ? "failed" : "stopped" };
	const main = await mainConnection(state);
	try {
		const renderer = await pageConnection(state);
		try {
			return {
				...state,
				identity: main.identity,
				page: renderer.page,
				phase: renderer.page.ready && !renderer.page.splash ? "ready" : "renderer",
			};
		} finally {
			renderer.client.close();
		}
	} finally {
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

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { PI_SDK_VERSION } from "../pi-sdk-version.mjs";
import { connect } from "../session-rendering-cdp.mjs";
import { disconnectDebugger, expectNativeExit, requestExitAndDisconnect } from "./native-exit.mjs";
import { checkPackagedHandbook } from "./packaged-handbook.mjs";

const exec = promisify(execFile);
const fixture = (name) => fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url));
const host = fixture("packaged-sdk.cjs");
const roles = ["wrapper", "leaf"];
const pause = () => new Promise((resolve) => setTimeout(resolve, 50));

async function until(check, deadline, description) {
	for (;;) {
		const value = await check();
		if (value) return value;
		if (Date.now() >= deadline) throw new Error(`Timed out: ${description}`);
		await pause();
	}
}

async function checkPackagedDesktopPet(ui) {
	const name = "ds-whale-maid";
	const invoke = (method, input) => ui.evaluate(`window.pi.${method}(${JSON.stringify(input)})`);
	const plugin = (await invoke("uiPluginsList")).find((entry) => entry.name === name);
	assert.equal(plugin?.builtin, true, `Packaged built-in desktop pet is missing: ${name}`);
	assert.ok(plugin.contributions.some((entry) => entry.region === "desktop.pet"));

	// Force a real build from the packaged source before enabling. This checks compilation,
	// independent of whether the host can display a native pet window (e.g. on Wayland).
	const rebuilt = await invoke("uiPluginsRebuild", { name });
	assert.equal(rebuilt.ok, true, rebuilt.error ?? `Could not compile ${name}`);
	await invoke("uiPluginsSetPluginEnabled", { name, enabled: true });
	try {
		const result = await ui.evaluate(`(async () => {
			const { error, manifest, code } = await window.pi.uiPluginsReadCode(${JSON.stringify({ name })});
			return { error, name: manifest?.name, codeLength: typeof code === 'string' ? code.trim().length : 0 };
		})()`);
		assert.equal(result.error, undefined, result.error);
		assert.equal(result.name, name, "Must read the rebuilt desktop pet");
		assert.ok(result.codeLength > 0, `No compiled code returned for ${name}`);
	} finally {
		await invoke("uiPluginsSetPluginEnabled", { name, enabled: false });
	}
	return name;
}

export function packagedSdkSmoke(paths, evidence, scenario, timeline) {
	const windows = scenario !== "resources";
	const abnormal = scenario === "abnormal";
	if (windows) assert.equal(process.platform, "win32");
	const token = randomUUID();
	const identities = {},
		observed = {};
	let stage;
	const at = (phase, source, message) => {
		stage = { phase, source, message };
	};
	const success = (detail) => timeline?.record(stage.phase, "observed", stage.source, detail);
	const args = {
		paths,
		sdkVersion: PI_SDK_VERSION,
		node: process.execPath,
		server: fileURLToPath(new URL("../fake-mcp-server.mjs", import.meta.url)),
	};
	const evaluate = (method, input) =>
		`process.getBuiltinModule('module').createRequire(${JSON.stringify(host)})(${JSON.stringify(host)})[${JSON.stringify(method)}](${JSON.stringify(input)})`;
	async function inspect(role, { stop = false, recordTimeout = true } = {}) {
		observed[role] = "unknown";
		let pid = identities[role]?.pid;
		if (!pid) {
			for (const tag of role === "leaf" ? ["leaf", "leaf-launch"] : [role]) {
				try {
					pid = Number(await readFile(join(evidence, `${tag}-${token}.pid`), "utf8"));
					break;
				} catch (error) {
					if (error.code !== "ENOENT") throw error;
				}
			}
			if (pid === undefined) {
				observed[role] = "pid-unrecorded";
				return null;
			}
		}
		assert.ok(Number.isSafeInteger(pid) && pid > 0, `Invalid ${role} fixture PID`);
		const command = join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe");
		const { stdout } = await exec(
			command,
			[
				"-NoLogo",
				"-NoProfile",
				"-NonInteractive",
				"-ExecutionPolicy",
				"Bypass",
				"-File",
				fixture("packaged-mcp-identity.ps1"),
				"-TargetPid",
				String(pid),
				"-Token",
				token,
				"-Role",
				role,
				...(identities[role] ? ["-ExpectedStartedAt", identities[role].startedAt] : []),
				...(stop ? ["-Stop"] : []),
			],
			{
				windowsHide: true,
				timeout: 60000,
				maxBuffer: 65536,
				env: {
					SystemRoot: process.env.SystemRoot,
					PATH: process.env.PATH,
					TEMP: paths.tmp,
					TMP: paths.tmp,
					USERPROFILE: paths.home,
				},
			},
		).catch((error) => {
			if (
				recordTimeout &&
				!cleaning &&
				((error.killed && error.signal === "SIGTERM") || error.code === "ETIMEDOUT")
			)
				timeline?.fail(stage.phase, "identity-probe", `Windows identity probe timed out (${role})`);
			throw error;
		});
		const status = JSON.parse(stdout);
		assert.ok(
			["owned", "missing", "reused", "foreign"].includes(status.state),
			"Invalid OS process observation",
		);
		observed[role] = status.state;
		return status.state === "owned" ? status : null;
	}
	async function alive(role) {
		assert.ok(identities[role], `Expected recorded ${role} identity`);
		return !!(await inspect(role));
	}
	let result, cleaning;
	let launchAttempted = false;
	const states = () =>
		Object.fromEntries(
			roles.map((role) => [role, identities[role] ? (observed[role] ?? "unknown") : "unknown"]),
		);
	return {
		async run(child, output, ui) {
			let main, detaching, mainOwned, closeCdpSent, closeIpcObserved;
			const disconnect = () => {
				if (!main) return;
				detaching ??= disconnectDebugger(main, mainOwned ? timeline : undefined);
				return detaching;
			};
			try {
				at("host-identity", "main-inspector", "Could not verify the owned application inspector");
				const inspector = output.match(/Debugger listening on (ws:\/\/127\.0\.0\.1:\d+\/\S+)/)?.[1];
				assert.ok(inspector, "Packaged main inspector did not start");
				main = await connect(Number(new URL(inspector).port), {
					select: (target) => target.type === "node",
					timeoutMs: 45000,
				});
				assert.equal(await main.eval("process.pid"), child.pid, "Inspector belongs to the owned application");
				mainOwned = true;
				success({ pid: child.pid });
				if (!windows) {
					at("sdk-resources", "main-inspector", "Packaged SDK runtime resource check failed");
					const resources = await main.eval(evaluate("start", args));
					const shutdownMs = await main.eval(evaluate("shutdown"));
					const resourceRoot = await main.eval("process.resourcesPath");
					await disconnect();
					success();
					// The SDK resource fixture verifies the effective agent, sessions and userData
					// before its writes and before invoking the pet enable IPC below.
					at("desktop-pet-compile", "renderer-ipc", "Packaged built-in desktop pet did not compile");
					const compiledDesktopPet = await checkPackagedDesktopPet(ui);
					success({ name: compiledDesktopPet });
					at("packaged-handbook", "renderer-ipc", "Packaged handbook or video skills check failed");
					await checkPackagedHandbook(ui, paths, resourceRoot);
					success();
					return {
						...resources,
						compiledDesktopPet,
						agentDocsRead: true,
						videoSkillsVerified: true,
						shutdownMs: Math.round(shutdownMs),
					};
				}
				at(
					"isolated-environment",
					"main-inspector",
					"Packaged application did not verify its isolated environment",
				);
				assert.equal(await main.eval(evaluate("verifyEnvironment", args)), true);
				success();
				at("mcp-ready", "renderer-ipc", "MCP session or echo transport did not become ready");
				const invoke = (method, input) =>
					ui.evaluate(
						`window.pi.forEnvironment({kind:'local'})[${JSON.stringify(method)}](${JSON.stringify(input)})`,
					);
				// Mark before the first IPC that can expose the wrapper to the app.
				launchAttempted = true;
				const { config } = await invoke("mcpConfigUpsert", {
					scope: "user",
					name: "windows-stdio",
					cwd: paths.project,
					exposure: "direct",
					command: args.node,
					args: [fixture("packaged-mcp-wrapper.mjs"), "wrapper", evidence, token],
				});
				assert.deepEqual(config.errors, []);
				const session = await invoke("createSession", { options: { cwd: paths.project } });
				assert.equal(session.active, true);
				const isOurSession = (item) => item.meta.sessionId === session.sessionId;
				assert.ok(
					(await invoke("getLoadedSessions")).some(isOurSession),
					"Session must be loaded before close",
				);
				const saved = relative(join(paths.agent, "sessions"), session.sessionFile);
				assert.ok(saved && !saved.startsWith("..") && !isAbsolute(saved), "App session must be isolated");
				const { runtime } = await invoke("mcpConfigList", { cwd: paths.project });
				const instance = runtime?.instances.find((item) => item.sessionId === session.sessionId);
				assert.ok(instance?.available, "The session must own an MCP runtime instance");
				assert.equal(
					instance.servers.find((server) => server.name === "windows-stdio")?.state,
					"not-started",
				);
				await invoke("mcpReconnect", { instanceId: instance.instanceId, name: "windows-stdio" });
				await until(
					async () => {
						const current = await invoke("mcpConfigList", { cwd: paths.project });
						return current.global.some(
							(server) =>
								server.name === "windows-stdio" &&
								server.state === "connected" &&
								server.tools.some((tool) => tool.name.endsWith("__echo")),
						);
					},
					Date.now() + 15000,
					"application's MCP transport to connect and register echo",
				);
				success();
				for (const role of roles) {
					at("fixture-identity", "identity-probe", `Could not establish ${role} process identity`);
					identities[role] = await until(() => inspect(role), Date.now() + 10000, `${role} identity`);
					const { pid, parentPid } = identities[role];
					success({ role, pid, parentPid });
				}
				at(
					"fixture-tree",
					"identity-probe",
					"Fixture process parentage or liveness did not match the scenario",
				);
				assert.equal(identities.wrapper.parentPid, child.pid, "Owned wrapper parent");
				assert.equal(identities.leaf.parentPid, identities.wrapper.pid, "Owned leaf parent");
				assert.ok(
					(await alive("wrapper")) && (await alive("leaf")),
					"Fixture tree must be alive before test",
				);
				success(states());
				if (abnormal) {
					at("host-exit", "native-child", "Expected abnormal native exit (79) was not observed");
					// Direct non-zero exit from the actual Electron main process: no app.quit(),
					// session_shutdown or fixture cleanup here. It exercises the SDK exit hook,
					// not an OS force-kill (which cannot execute JavaScript exit hooks).
					let requesting, requestReturned;
					const failedHandshake = () => {
						if (requestReturned)
							timeline?.fail(
								"debugger-disconnect",
								"main-inspector",
								"Debugger close handshake not confirmed",
							);
					};
					await expectNativeExit(
						child,
						() => {
							timeline?.record("host-exit", "requested", "main-inspector", { expected: 79 });
							requesting = requestExitAndDisconnect(
								async () => {
									try {
										await main.eval("setImmediate(()=>process.exit(79));true");
										requestReturned = true;
										timeline?.record("host-exit-request-return", "observed", "main-inspector");
									} catch (error) {
										// The CDP reply can be lost when the host actually exits. Only
										// classify this as a failure if the native exit also fails.
										timeline?.record("host-exit-request-return", "unknown", "main-inspector");
										throw error;
									}
								},
								async () => {
									// Node waits for the inspector before completing process.exit().
									try {
										if (!(await disconnect())) failedHandshake();
									} catch (error) {
										failedHandshake();
										throw error;
									}
								},
							);
							return requesting;
						},
						{ exitCode: 79, timeoutMs: 10000 },
					);
					if (timeline) {
						at("debugger-disconnect", "main-inspector", "Debugger close handshake not confirmed");
						const confirmed = await detaching?.catch(() => requesting);
						if (!confirmed) {
							await requesting; // Preserve a request rejection over an unknown handshake.
							assert.fail(stage.message);
						}
					}
					at(
						"fixture-tree-exit",
						"identity-probe",
						"Native exit did not remove both owned fixture processes before cleanup",
					);
					const gone = new Set();
					await until(
						async () => {
							for (const role of roles) {
								if (!gone.has(role) && !(await alive(role))) {
									gone.add(role);
									timeline?.record(`${role}-exit`, "observed", "identity-probe", states());
								}
							}
							return gone.size === roles.length;
						},
						Date.now() + 8000,
						"abnormal Electron exit to remove both identified processes without fixture cleanup",
					);
					success(states());
					result = { abnormalExitCode: 79, treeGoneBeforeCleanup: true, identities };
				} else {
					at("wrapper-exit", "identity-probe", "Wrapper did not exit when released");
					timeline?.record("wrapper-exit", "requested", "fixture-release-file");
					await writeFile(join(evidence, `release-${token}`), "exit wrapper only", { flag: "wx" });
					await until(async () => !(await alive("wrapper")), Date.now() + 8000, "wrapper to exit");
					success(states());
					at("fixture-leaf-survival", "identity-probe", "Fixture leaf exited before the close request");
					assert.ok(await alive("leaf"), "A live leaf must still hold inherited stdio pipes");
					success(states());
					at("sdk-close-cdp", "renderer-cdp", "Could not send the close-session CDP command");
					const started = performance.now();
					const { closed, durationMs } = await ui.evaluate(
						`(async () => {
						const ipc = window.pi.forEnvironment({kind:'local'});
						const started = performance.now();
						const closed = await ipc.closeSession(${JSON.stringify({ sessionId: session.sessionId, intent: "user" })});
						return { closed, durationMs: Math.round(performance.now() - started) };
					})()`,
						() => {
							closeCdpSent = true;
							timeline?.record("sdk-close-cdp", "requested", "renderer-cdp");
							at("sdk-close-return", "renderer-cdp", "No renderer reply confirming close-session IPC");
						},
					);
					closeIpcObserved = true;
					timeline?.record("sdk-close-ipc", "observed", "renderer-ipc");
					const shutdownMs = Math.round(performance.now() - started);
					timeline?.record("sdk-close-return", "observed", "renderer-ipc", {
						durationMs,
						assertionMs: shutdownMs,
					});
					at("session-closed", "renderer-ipc", "Application did not close its active MCP session");
					assert.equal(closed.closed, true, "Application must close its active MCP session");
					at("sdk-close-bound", "renderer-ipc", "MCP session close exceeded its 6500 ms bound");
					assert.ok(shutdownMs < 6500, `MCP session close was not bounded: ${shutdownMs} ms`);
					success();
					at("session-unloaded", "renderer-ipc", "Closed session remained active or could not be verified");
					const loaded = await invoke("getLoadedSessions");
					assert.ok(!loaded.some(isOurSession), "Closed session must not remain active");
					success();
					at("fixture-leaf-survival", "identity-probe", "Fixture leaf did not outlast session close");
					assert.ok(await alive("leaf"), "The leaf must outlast session close, not release its pipes first");
					success(states());
					result = { shutdownMs, sessionClosed: true, survivingPipeFixture: true, identities };
				}
			} catch (error) {
				timeline?.fail(stage.phase, stage.source, stage.message);
				if (scenario === "bounded" && !closeIpcObserved)
					timeline?.record("sdk-close-ipc", closeCdpSent ? "unknown" : "not-run", "renderer-ipc");
				await disconnect()?.catch(() => {
					timeline?.cleanupFailure("main-inspector", "Debugger disconnection failed during cleanup");
				});
				throw error;
			}
			await disconnect();
			return { sdkVersion: PI_SDK_VERSION, ...result };
		},
		async beforeCleanup() {
			// Use fresh checks, not the last successful observation from before the failure.
			// A timed-out probe cannot establish absence; never probe unverified PIDs here.
			await Promise.allSettled(
				roles.map(async (role) => {
					if (identities[role] && observed[role] !== "unknown") await inspect(role, { recordTimeout: false });
				}),
			);
			return states();
		},
		cleanup() {
			if (!windows) return;
			cleaning ??= cleanupFixtures();
			return cleaning;
		},
	};
	async function cleanupFixtures() {
		timeline?.record("cleanup", "requested", "fixture-cleanup");
		const outcomes = await Promise.allSettled(
			[...roles].reverse().map(async (role) => {
				identities[role] ??= await inspect(role);
				if (!identities[role] && launchAttempted) {
					assert.equal(observed[role], "missing", `Cannot verify cleanup of attempted MCP ${role}`);
				}
				if (identities[role] && (await alive(role))) {
					timeline?.record("fixture-stop", "requested", "identity-probe", { role });
					await inspect(role, { stop: true });
				}
				if (identities[role]) {
					observed[role] = "unknown";
					assert.ok(!(await alive(role)), `Fixture ${role} survived cleanup`);
				}
			}),
		);
		const errors = outcomes
			.filter((outcome) => outcome.status === "rejected")
			.map((outcome) => String(outcome.reason));
		timeline?.record("after-cleanup", errors.length ? "unknown" : "observed", "fixture-cleanup", states());
		await writeFile(
			join(evidence, "windows-mcp-cleanup.json"),
			JSON.stringify(
				{ token, identities, observed, launchAttempted, result, cleaned: !errors.length, errors },
				null,
				2,
			),
		);
		assert.deepEqual(errors, [], "Windows MCP fixture cleanup");
	}
}

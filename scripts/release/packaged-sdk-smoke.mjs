import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { PI_SDK_VERSION } from "../pi-sdk-version.mjs";
import { connect } from "../session-rendering-cdp.mjs";
import { expectNativeExit } from "./native-exit.mjs";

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

export function packagedSdkSmoke(paths, evidence, scenario) {
	const windows = scenario !== "resources";
	const abnormal = scenario === "abnormal";
	if (windows) assert.equal(process.platform, "win32");
	const token = randomUUID();
	const identities = {},
		observed = {};
	const args = {
		paths,
		sdkVersion: PI_SDK_VERSION,
		node: process.execPath,
		server: fileURLToPath(new URL("../fake-mcp-server.mjs", import.meta.url)),
	};
	const evaluate = (method, input) =>
		`process.getBuiltinModule('module').createRequire(${JSON.stringify(host)})(${JSON.stringify(host)})[${JSON.stringify(method)}](${JSON.stringify(input)})`;
	async function inspect(role, { stop = false } = {}) {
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
		);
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
	return {
		async run(child, output, ui) {
			const inspector = output.match(/Debugger listening on (ws:\/\/127\.0\.0\.1:\d+\/\S+)/)?.[1];
			assert.ok(inspector, "Packaged main inspector did not start");
			const main = await connect(Number(new URL(inspector).port), {
				select: (target) => target.type === "node",
				timeoutMs: 45000,
			});
			try {
				assert.equal(await main.eval("process.pid"), child.pid, "Inspector belongs to the owned application");
				if (!windows) {
					const resources = await main.eval(evaluate("start", args));
					const shutdownMs = await main.eval(evaluate("shutdown"));
					return { ...resources, shutdownMs: Math.round(shutdownMs) };
				}
				assert.equal(await main.eval(evaluate("verifyEnvironment", args)), true);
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
				for (const role of roles) {
					identities[role] = await until(() => inspect(role), Date.now() + 10000, `${role} identity`);
				}
				assert.equal(identities.wrapper.parentPid, child.pid, "Owned wrapper parent");
				assert.equal(identities.leaf.parentPid, identities.wrapper.pid, "Owned leaf parent");
				assert.ok(
					(await alive("wrapper")) && (await alive("leaf")),
					"Fixture tree must be alive before test",
				);
				if (abnormal) {
					// Direct non-zero exit from the actual Electron main process: no app.quit(),
					// session_shutdown or fixture cleanup here. It exercises the SDK exit hook,
					// not an OS force-kill (which cannot execute JavaScript exit hooks).
					await expectNativeExit(
						child,
						async () => {
							await main.eval("setImmediate(()=>process.exit(79));true");
							// Node waits for an attached inspector before completing process.exit().
							main.close();
						},
						{ exitCode: 79, timeoutMs: 10000 },
					);
					await until(
						async () => !(await alive("wrapper")) && !(await alive("leaf")),
						Date.now() + 8000,
						"abnormal Electron exit to remove both identified processes without fixture cleanup",
					);
					result = { abnormalExitCode: 79, treeGoneBeforeCleanup: true, identities };
				} else {
					await writeFile(join(evidence, `release-${token}`), "exit wrapper only", { flag: "wx" });
					await until(async () => !(await alive("wrapper")), Date.now() + 8000, "wrapper to exit");
					assert.ok(await alive("leaf"), "A live leaf must still hold inherited stdio pipes");
					const started = performance.now();
					const closed = await invoke("closeSession", { sessionId: session.sessionId, intent: "user" });
					const shutdownMs = Math.round(performance.now() - started);
					assert.equal(closed.closed, true, "Application must close its active MCP session");
					assert.ok(shutdownMs < 6500, `MCP session close was not bounded: ${shutdownMs} ms`);
					const loaded = await invoke("getLoadedSessions");
					assert.ok(!loaded.some(isOurSession), "Closed session must not remain active");
					assert.ok(await alive("leaf"), "The leaf must outlast session close, not release its pipes first");
					result = { shutdownMs, sessionClosed: true, survivingPipeFixture: true, identities };
				}
				return { sdkVersion: PI_SDK_VERSION, ...result };
			} finally {
				main.close();
			}
		},
		cleanup() {
			if (!windows) return;
			cleaning ??= cleanupFixtures();
			return cleaning;
		},
	};
	async function cleanupFixtures() {
		const outcomes = await Promise.allSettled(
			[...roles].reverse().map(async (role) => {
				identities[role] ??= await inspect(role);
				if (!identities[role] && launchAttempted) {
					assert.equal(observed[role], "missing", `Cannot verify cleanup of attempted MCP ${role}`);
				}
				if (identities[role] && (await alive(role))) await inspect(role, { stop: true });
				if (identities[role]) assert.ok(!(await alive(role)), `Fixture ${role} survived cleanup`);
			}),
		);
		const errors = outcomes
			.filter((outcome) => outcome.status === "rejected")
			.map((outcome) => String(outcome.reason));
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

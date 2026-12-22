import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { executionContract, REMOTE_PROTOCOL_VERSION, type RuntimeInfo } from "@percho/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
	spawn: vi.fn(),
	info: undefined as unknown,
	stopConfirmed: true,
	installedReleaseId: undefined as string | undefined,
	preflightExtras: {} as Record<string, unknown>,
	attachBusy: 0,
	stopCalls: 0,
}));
vi.mock("node:child_process", () => ({ spawn: fixture.spawn }));

import { readRuntimeFrames } from "../src/runtime/frames";
import { SshRuntimeConnection, stopSshRuntime, validateSshAlias } from "../src/runtime/ssh";

beforeEach(() => {
	fixture.stopConfirmed = true;
	fixture.installedReleaseId = undefined;
	fixture.preflightExtras = {};
	fixture.attachBusy = 0;
	fixture.stopCalls = 0;
	fixture.info = {
		...executionContract(),
		protocol: REMOTE_PROTOCOL_VERSION,
		sdkVersion: "1.4.0",
		runtimeVersion: "0.1.0",
		environmentId: "data",
		instanceId: "instance",
		uid: 1000,
		pid: 123,
		startedAt: 1,
		canonicalAgentDir: "/远端/用户/agent",
	} satisfies RuntimeInfo;
	fixture.spawn.mockReset();
	fixture.spawn.mockImplementation((_file: string, args: string[]) => {
		const child = Object.assign(new EventEmitter(), {
			stdout: new PassThrough(),
			stderr: new PassThrough(),
			stdin: new PassThrough(),
			kill: vi.fn(),
		});
		child.kill.mockImplementation(() => {
			child.emit("close", null);
			return true;
		});
		if (args.includes("-G"))
			queueMicrotask(() => {
				child.stdout.write("hostname server\nuser developer\nport 22\n");
				child.emit("close", 0);
			});
		else if (args.at(-1)?.includes("process.report.getReport()"))
			queueMicrotask(() => {
				child.stdout.write(
					JSON.stringify({
						uid: 1000,
						home: "/远端/用户",
						node: "/usr/bin/node",
						nodeVersion: "22.19.0",
						platform: "linux",
						arch: "arm64",
						glibc: "2.35",
						commands: { sh: true, tar: true, sha256sum: true, flock: true, setsid: true },
						installed: true,
						installedReleaseId: fixture.installedReleaseId,
						...fixture.preflightExtras,
					}),
				);
				child.emit("close", 0);
			});
		else if (args.at(-1)?.endsWith(" start"))
			queueMicrotask(() => {
				const bytes = Buffer.from(JSON.stringify(fixture.info));
				for (let offset = 0; offset < bytes.length; offset += 2)
					child.stdout.write(bytes.subarray(offset, offset + 2));
				child.emit("close", 0);
			});
		else if (args.at(-1)?.endsWith(" wait-stopped"))
			queueMicrotask(() => {
				child.stdout.write(JSON.stringify({ stopped: fixture.stopConfirmed }));
				child.emit("close", 0);
			});
		else
			child.stdin.on(
				"data",
				readRuntimeFrames(
					(value) => {
						const request = value as { type: string; id: string };
						if (request.type === "attach" && fixture.attachBusy > 0) {
							fixture.attachBusy--;
							child.stdout.write(
								`${JSON.stringify({ type: "result", id: request.id, code: "BUSY", error: "Runtime already controlled" })}\n`,
							);
							return;
						}
						if (request.type === "stop") fixture.stopCalls++;
						child.stdout.write(
							`${JSON.stringify({ type: "result", id: request.id, result: request.type === "attach" ? { info: fixture.info, epoch: 1 } : { ok: true } })}\n`,
						);
					},
					(error) => {
						throw error;
					},
				),
			);
		return child;
	});
});

describe("SSH runtime boundary", () => {
	it("advertises legacy catalog search but not the desktop catalog methods", () => {
		const { methods } = executionContract();
		expect(methods).toContain("searchCatalog");
		expect(methods).not.toContain("getPackageCatalog");
		expect(methods).not.toContain("refreshPackageCatalog");
	});
	it("waits for a same-tag controller without requiring the business contract", async () => {
		fixture.info = { ...(fixture.info as RuntimeInfo), releaseId: "v0.1.0", methods: [] };
		const service = { ...(fixture.info as RuntimeInfo), controller: { clientTag: "ours" } };
		fixture.preflightExtras = {
			serviceState: "running",
			service,
			agentDir: service.canonicalAgentDir,
			environmentId: service.environmentId,
		};
		fixture.attachBusy = 1;
		const probe = {
			alias: "company",
			target: { hostname: "server", user: "developer", port: "22" },
			uid: 1000,
			home: "/远端/用户",
			node: "/usr/bin/node",
			agentDir: service.canonicalAgentDir,
			environmentId: service.environmentId,
			serviceState: "running",
			service,
		} as import("@percho/shared").SshPreflight;
		expect(await stopSshRuntime(probe, new AbortController().signal, "ours")).toBe("stopped");
		expect(fixture.stopCalls).toBe(1);
	});
	it("marks other-controller busy as a stop not sent", async () => {
		fixture.info = { ...(fixture.info as RuntimeInfo), releaseId: "v0.1.0" };
		const service = { ...(fixture.info as RuntimeInfo), controller: { clientTag: "other" } };
		fixture.preflightExtras = {
			serviceState: "running",
			service,
			agentDir: service.canonicalAgentDir,
			environmentId: service.environmentId,
		};
		fixture.attachBusy = 1;
		const probe = {
			alias: "company",
			target: { hostname: "server", user: "developer", port: "22" },
			uid: 1000,
			home: "/远端/用户",
			node: "/usr/bin/node",
			agentDir: service.canonicalAgentDir,
			environmentId: service.environmentId,
			serviceState: "running",
			service,
		} as import("@percho/shared").SshPreflight;
		await expect(stopSshRuntime(probe, new AbortController().signal, "ours")).rejects.toThrow(
			"STOP_NOT_SENT",
		);
		expect(fixture.stopCalls).toBe(0);
	});
	it("does not stop a changed attached instance", async () => {
		fixture.info = { ...(fixture.info as RuntimeInfo), releaseId: "v0.1.0" };
		const service = { ...(fixture.info as RuntimeInfo), controller: null };
		fixture.preflightExtras = {
			serviceState: "running",
			service,
			agentDir: service.canonicalAgentDir,
			environmentId: service.environmentId,
		};
		const probe = {
			alias: "company",
			target: { hostname: "server", user: "developer", port: "22" },
			uid: 1000,
			home: "/远端/用户",
			node: "/usr/bin/node",
			agentDir: service.canonicalAgentDir,
			environmentId: service.environmentId,
			serviceState: "running",
			service,
		} as import("@percho/shared").SshPreflight;
		fixture.info = { ...(fixture.info as RuntimeInfo), instanceId: "replacement" };
		expect(await stopSshRuntime(probe, new AbortController().signal, "ours")).toBe("changed");
		expect(fixture.stopCalls).toBe(0);
	});
	it("starts the installed release when a stale socket left its owner lock released", async () => {
		fixture.preflightExtras = { serviceState: "unreachable", ownerReleased: true };
		const connection = await SshRuntimeConnection.connect("company", {
			signal: new AbortController().signal,
			onEvent: () => {},
			onClose: () => {},
		});
		expect(fixture.spawn.mock.calls.some(([, args]) => args.at(-1).endsWith(" start"))).toBe(true);
		await connection.disconnect();
	});
	it("refuses to start over an unreachable socket while the owner lock is held", async () => {
		fixture.preflightExtras = { serviceState: "unreachable", ownerReleased: false };
		await expect(
			SshRuntimeConnection.connect("company", {
				signal: new AbortController().signal,
				onEvent: () => {},
				onClose: () => {},
			}),
		).rejects.toThrow("may be active but unreachable");
		expect(fixture.spawn.mock.calls.some(([, args]) => args.at(-1).endsWith(" start"))).toBe(false);
	});
	it("rejects an equal-precedence different installed identity during fresh preflight", async () => {
		fixture.installedReleaseId = "v0.1.0+private";
		await expect(
			SshRuntimeConnection.connect("company", {
				signal: new AbortController().signal,
				expectedReleaseId: "v0.1.0",
				onEvent: () => {},
				onClose: () => {},
			}),
		).rejects.toThrow("equal version precedence");
		expect(fixture.spawn).toHaveBeenCalledTimes(2);
	});
	it("starts the selected expected release using the locked bootstrap", async () => {
		fixture.installedReleaseId = "v0.1.0";
		fixture.info = { ...(fixture.info as RuntimeInfo), releaseId: "v0.1.0" };
		const original = fixture.spawn.getMockImplementation();
		if (!original) throw new Error("Missing spawn mock");
		fixture.spawn.mockImplementation((file: string, args: string[]) => {
			if (args.at(-1)?.includes("START_LOCKED_RUNTIME")) {
				const child = original(file, args);
				queueMicrotask(() => {
					child.stdout.write(JSON.stringify(fixture.info));
					child.emit("close", 0);
				});
				return child;
			}
			return original(file, args);
		});
		const phases: string[] = [];
		const connection = await SshRuntimeConnection.connect("company", {
			signal: new AbortController().signal,
			expectedReleaseId: "v0.1.0",
			expectedArtifact: { releaseId: "v0.1.0", arch: "arm64", bytes: 1, sha256: "a".repeat(64), protocol: 3 },
			onPhase: (phase) => phases.push(phase),
			onEvent: () => {},
			onClose: () => {},
		});
		expect(phases).toEqual(["starting", "attaching"]);
		expect(fixture.spawn.mock.calls[2]?.[1].at(-1)).toContain("a".repeat(64));
		await connection.disconnect();
	});
	it.each([true, false])("waits for local bridge exit after stop confirmation=%s", async (confirmed) => {
		fixture.stopConfirmed = confirmed;
		const connection = await SshRuntimeConnection.connect("company", {
			signal: new AbortController().signal,
			onEvent: () => {},
			onClose: () => {},
		});
		const child = fixture.spawn.mock.results[3].value;
		child.kill.mockImplementation(() => true);
		let settled = false,
			failure: unknown;
		const stopped = connection.stopService().then(
			() => {
				settled = true;
			},
			(error) => {
				settled = true;
				failure = error;
			},
		);
		try {
			await vi.waitFor(() =>
				expect(fixture.spawn.mock.calls.some(([, args]) => args.at(-1)?.endsWith(" wait-stopped"))).toBe(
					true,
				),
			);
			await new Promise((resolve) => setImmediate(resolve));
			expect(settled).toBe(false);
		} finally {
			child.emit("close", null);
			await stopped;
		}
		if (confirmed) expect(failure).toBeUndefined();
		else expect(failure).toBeInstanceOf(Error);
	});
	it("waits for the bridge child to close on disconnect", async () => {
		const connection = await SshRuntimeConnection.connect("company", {
			signal: new AbortController().signal,
			onEvent: () => {},
			onClose: () => {},
		});
		const child = fixture.spawn.mock.results[3].value;
		child.kill.mockImplementation(() => true);
		let settled = false;
		const disconnected = Promise.resolve(connection.disconnect()).then(() => {
			settled = true;
		});
		await Promise.resolve();
		expect(settled).toBe(false);
		child.emit("close", null);
		await disconnected;
	});
	it("waits for bridge close after an attach error", async () => {
		const original = fixture.spawn.getMockImplementation();
		if (!original) throw new Error("Missing spawn mock");
		let bridge: ReturnType<typeof original>;
		fixture.spawn.mockImplementation((file: string, args: string[]) => {
			const child = original(file, args);
			if (args.at(-1)?.endsWith(" bridge")) {
				bridge = child;
				child.kill.mockImplementation(() => true);
				queueMicrotask(() => child.emit("error", new Error("bridge error")));
			}
			return child;
		});
		let settled = false;
		const result = SshRuntimeConnection.connect("company", {
			signal: new AbortController().signal,
			onEvent: () => {},
			onClose: () => {},
		}).catch((error: unknown) => {
			settled = true;
			return error;
		});
		await new Promise((resolve) => setImmediate(resolve));
		expect(settled).toBe(false);
		if (!bridge) throw new Error("Bridge was not spawned");
		bridge.emit("close", null);
		expect(await result).toBeInstanceOf(Error);
	});
	it.each([
		"-oProxyCommand=touch",
		"company;touch proof",
		"user@host",
		"host\nother",
		"*",
		"../host",
		"host\0",
	])("rejects destination expressions before spawning SSH: %s", async (alias) => {
		await expect(
			SshRuntimeConnection.connect(alias, {
				signal: new AbortController().signal,
				onEvent: () => {},
				onClose: () => {},
			}),
		).rejects.toThrow("concrete SSH Host alias");
		expect(fixture.spawn).not.toHaveBeenCalled();
	});
	it("accepts a legacy SSH runtime but refuses goal writes without losing ordinary chat", async () => {
		const info = fixture.info as RuntimeInfo;
		fixture.info = { ...info, methods: info.methods.filter((method) => method !== "setSessionGoal") };
		const connection = await SshRuntimeConnection.connect("company", {
			signal: new AbortController().signal,
			onEvent: () => {},
			onClose: () => {},
		});
		try {
			await expect(
				connection.invoke("setSessionGoal", { sessionId: "same", action: "start", text: "Fix CI" }),
			).rejects.toThrow("[PERCHO_REMOTE_METHOD_UNSUPPORTED]");
			await expect(
				connection.invoke("prompt", { sessionId: "same", text: "ordinary chat" }),
			).resolves.toEqual({ ok: true });
		} finally {
			await connection.disconnect();
		}
	});
	it("accepts a remote runtime that omits optional navigation and directory methods", async () => {
		const info = fixture.info as RuntimeInfo;
		fixture.info = {
			...info,
			methods: info.methods.filter(
				(method) => !["getSessionNavigation", "listProjectDirectories"].includes(method),
			),
		};
		const connection = await SshRuntimeConnection.connect("company", {
			signal: new AbortController().signal,
			onEvent: () => {},
			onClose: () => {},
		});
		connection.disconnect();
		expect(fixture.spawn).toHaveBeenCalledTimes(4);
	});
	it("accepts a newer remote that advertises extra optional execution methods", async () => {
		const info = fixture.info as RuntimeInfo;
		fixture.info = { ...info, methods: [...info.methods, "futureMethod"] };
		const connection = await SshRuntimeConnection.connect("company", {
			signal: new AbortController().signal,
			onEvent: () => {},
			onClose: () => {},
		});
		connection.disconnect();
	});
	it.each([
		"abort",
		"getSessionHistoryPage",
		"startProviderLogin",
		"respondProviderLogin",
		"cancelProviderLogin",
	])(
		"rejects an incomplete contract missing required method %s before opening a business bridge",
		async (missing) => {
			const info = fixture.info as RuntimeInfo;
			fixture.info = { ...info, methods: info.methods.filter((method) => method !== missing) };
			await expect(
				SshRuntimeConnection.connect("company", {
					signal: new AbortController().signal,
					onEvent: () => {},
					onClose: () => {},
				}),
			).rejects.toThrow("incompatible execution/event contract");
			expect(fixture.spawn).toHaveBeenCalledTimes(3);
		},
	);
	it("rejects a runtime missing provider login events before opening a business bridge", async () => {
		const info = fixture.info as RuntimeInfo;
		fixture.info = {
			...info,
			subscriptions: info.subscriptions.filter((method) => method !== "onProviderLoginEvent"),
		};
		await expect(
			SshRuntimeConnection.connect("company", {
				signal: new AbortController().signal,
				onEvent: () => {},
				onClose: () => {},
			}),
		).rejects.toThrow("incompatible execution/event contract");
		expect(fixture.spawn).toHaveBeenCalledTimes(3);
	});
	it.each([2, 4, 5, 6, 7, 8])(
		"rejects older event contract %s, including login completion returned by invoke",
		async (eventContract) => {
			fixture.info = { ...(fixture.info as RuntimeInfo), eventContract };
			await expect(
				SshRuntimeConnection.connect("company", {
					signal: new AbortController().signal,
					onEvent: () => {},
					onClose: () => {},
				}),
			).rejects.toThrow("incompatible execution/event contract");
		},
	);
	it("preserves split UTF-8 identity, strictly verifies hosts and uses a bridge bound to that runtime", async () => {
		const connection = await SshRuntimeConnection.connect("company-dev", {
			signal: new AbortController().signal,
			onEvent: () => {},
			onClose: () => {},
		});
		try {
			expect(connection.info.canonicalAgentDir).toBe("/远端/用户/agent");
			expect(validateSshAlias("company-dev")).toBe("company-dev");
			const args = fixture.spawn.mock.calls[2]?.[1] as string[];
			expect(args).toContain("-oStrictHostKeyChecking=yes");
			expect(args).toContain("-oBatchMode=yes");
			expect(args).toContain("-oForwardAgent=no");
			expect(args).toContain("-T");
			expect(args).toContain("-oControlPath=none");
			expect(args.slice(-3, -1)).toEqual(["--", "company-dev"]);
			expect(await connection.invoke("getStats", { sessionId: "same" })).toEqual({ ok: true });
		} finally {
			connection.disconnect();
		}
	});
});

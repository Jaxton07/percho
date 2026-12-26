import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
	CHANNEL_TABLE,
	environmentInvocation,
	executionContract,
	type RemoteConnectionStatus,
	type RemoteRecordCommand,
	type RuntimeInfo,
	type SshPreflight,
	SUBSCRIPTION_TABLE,
} from "@percho/shared";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
	directory: "",
	probe: vi.fn(),
	host: vi.fn(),
	resolveNode: vi.fn(),
	stageNode: vi.fn(),
	resolveTarget: vi.fn(),
	connect: vi.fn(),
	close: vi.fn(),
	stop: vi.fn(),
	send: vi.fn(),
	detach: vi.fn(),
	observe: vi.fn(),
	detachNotices: vi.fn(),
	attach: vi.fn(),
	manifest: vi.fn(),
	download: vi.fn(),
	install: vi.fn(),
	inspectRelease: vi.fn(),
	selectRelease: vi.fn(),
	maintain: vi.fn(),
	failCatalogRename: false,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
	const fs = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...fs,
		rename: async (from: string, to: string) => {
			if (fixture.failCatalogRename && to === `${fixture.directory}/remote-connection.json`)
				throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
			return fs.rename(from, to);
		},
	};
});
vi.mock("electron", () => ({
	app: { getPath: () => fixture.directory, getAppPath: () => fixture.directory, isPackaged: false },
}));
vi.mock("./task-notifications", () => ({
	observeTaskNotification: fixture.observe,
	taskNotificationObserver: { detach: fixture.detachNotices, delete: vi.fn(), unload: vi.fn() },
	pendingInteractionNotifications: { detach: vi.fn(), request: vi.fn(), resolve: vi.fn() },
}));
vi.mock("./ipc/send", () => ({ sendToRenderer: fixture.send }));
vi.mock("./remote-runtime-download", () => ({
	readRuntimeManifest: fixture.manifest,
	downloadRuntimeArtifact: fixture.download,
	managedNodeArtifact: (arch: string) => ({ ...managedNode, arch }),
}));
vi.mock("@percho/backend", async () => {
	const storage = await import("../../../backend/src/json-store");
	const ssh = await import("../../../backend/src/runtime/ssh-preflight");
	const args = await import("../../../backend/src/runtime/ssh-arguments");
	const client = await import("../../../backend/src/runtime/client");
	const logging = await import("../../../backend/src/log");
	return {
		createLogger: logging.createLogger,
		...storage,
		...ssh,
		preflightSsh: fixture.probe,
		probeSshBootstrapHost: fixture.host,
		resolveSshNode: fixture.resolveNode,
		stageSshManagedNode: fixture.stageNode,
		resolveSshTarget: fixture.resolveTarget,
		validateSshAlias: args.validateSshAlias,
		RemoteMutationUnknownError: client.RemoteMutationUnknownError,
		SshRuntimeConnection: { connect: fixture.connect },
		remoteAuthGuide: (alias: string, node: string) => ({
			sshCommand: `ssh ${alias}`,
			authCommand: `${node} auth`,
		}),
		installSshRuntime: fixture.install,
		inspectSshRuntimeRelease: fixture.inspectRelease,
		selectSshRuntime: fixture.selectRelease,
		stopSshRuntime: fixture.maintain,
	};
});

import { JsonStore } from "../../../backend/src/json-store";
import { RemoteMutationUnknownError } from "../../../backend/src/runtime/client";
import { environmentRouter } from "./environment-router";
import { RemoteConnectionManager } from "./remote-connection";

const probe: SshPreflight = {
	alias: "dev",
	target: { hostname: "server", user: "developer", port: "22" },
	uid: 1000,
	home: "/home/developer",
	node: "/usr/bin/node",
	nodeVersion: "22.19.0",
	platform: "linux",
	arch: "arm64",
	glibc: "2.35",
	commands: { sh: true, tar: true, sha256sum: true, flock: true, setsid: true },
	installed: true,
	installedReleaseId: "v1.0.0",
	agentDir: "/home/developer/.percho/agent",
	environmentId: "data",
	serviceState: "stopped",
};
const managedNode = {
	version: "24.1.0",
	bytes: 24,
	sha256: "b".repeat(64),
	executableSha256: "c".repeat(64),
};
const managedPath = "/home/developer/.percho/runtimes/node/bin/node";
const stagedPath = "/home/developer/.percho/staging/node/bin/node";
const manifest = {
	releaseId: "v1.0.0",
	runtimeVersion: "1.0.0",
	protocol: 3,
	artifacts: { arm64: { bytes: 42, sha256: "a".repeat(64) } },
};
function runtimeInfo(releaseId = "v1.0.0"): RuntimeInfo {
	return {
		...executionContract(),
		sdkVersion: "1.5.1",
		protocol: 3,
		releaseId,
		runtimeVersion: releaseId.slice(1),
		environmentId: "data",
		instanceId: "old-instance",
		canonicalAgentDir: "/home/developer/.percho/agent",
		uid: probe.uid,
		pid: 42,
		startedAt: 1,
	};
}
let manager: RemoteConnectionManager;
async function command(id?: string): Promise<RemoteRecordCommand> {
	const status = await manager.getStatus();
	const connectionId = id ?? status.connectionId;
	const target = connectionId ? status.connections?.[connectionId] : undefined;
	if (!connectionId || !target?.epoch || target.generation === undefined)
		throw new Error("Missing test target");
	return { epoch: target.epoch, generation: target.generation, connectionId };
}
async function add(alias = "dev"): Promise<string> {
	const catalog = await manager.getCatalog(),
		status = await manager.getStatus();
	return (
		await manager.add({
			epoch: catalog.epoch,
			generation: status.generation ?? 0,
			catalogRevision: catalog.revision,
			alias,
		})
	).connectionId;
}
async function connect(alias = "dev") {
	const catalog = await manager.getCatalog();
	const id = catalog.records.find((r) => r.alias === alias)?.connectionId ?? (await add(alias));
	return manager.connect(await command(id));
}
async function disconnect() {
	await manager.disconnect(await command());
}
function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

beforeEach(async () => {
	vi.resetAllMocks();
	fixture.failCatalogRename = false;
	const root = fileURLToPath(new URL("../../../../.local/tmp/multi-ssh-main/manager-tests", import.meta.url));
	await mkdir(root, { recursive: true });
	fixture.directory = await mkdtemp(`${root}/case-`);
	fixture.probe.mockImplementation(async (alias: string) => ({ ...probe, alias }));
	fixture.host.mockResolvedValue({ ...probe, root: `${probe.home}/.percho`, agentDataExists: true });
	fixture.manifest.mockResolvedValue(manifest);
	fixture.download.mockImplementation(async (_item, _directory, _signal, _request, onDownloading) => {
		onDownloading?.();
		return "/isolated/archive";
	});
	fixture.inspectRelease.mockResolvedValue(false);
	fixture.selectRelease.mockResolvedValue(false);
	fixture.install.mockImplementation(async () => {
		fixture.probe.mockResolvedValue(probe);
	});
	fixture.maintain.mockImplementation(async () => {
		fixture.probe.mockResolvedValue({ ...probe, installedReleaseId: "v0.6.10", ownerReleased: true });
		return "stopped";
	});
	fixture.stop.mockResolvedValue(undefined);
	fixture.close.mockResolvedValue(undefined);
	const attach = environmentRouter.attach.bind(environmentRouter);
	fixture.attach.mockImplementation((...args: Parameters<typeof attach>) => {
		const detach = attach(...args);
		return () => {
			detach();
			fixture.detach();
		};
	});
	vi.spyOn(environmentRouter, "attach").mockImplementation(fixture.attach);
	fixture.connect.mockImplementation(async (_alias, options) => ({
		info: {
			instanceId: "instance",
			releaseId: options.expectedReleaseId ?? "v1.0.0",
			runtimeVersion: (options.expectedReleaseId ?? "v1.0.0").slice(1),
			environmentId: options.preflight.environmentId ?? "data",
			uid: options.preflight.uid,
			canonicalAgentDir: options.preflight.agentDir,
		},
		disconnect: fixture.close,
		stopService: fixture.stop,
		invoke: vi.fn(),
	}));
	manager = new RemoteConnectionManager();
});
afterEach(async () => {
	await manager.shutdown();
	vi.useRealTimers();
	vi.restoreAllMocks();
	await rm(fixture.directory, { recursive: true, force: true });
});

function missingShellNode() {
	fixture.probe.mockImplementation(async (_alias, _signal, node) => {
		if (!node) throw new Error("NODE_REQUIRED: Node is not visible to non-interactive SSH");
		return { ...probe, agentDataExists: true, node, nodeVersion: "24.1.0" };
	});
}

describe("Percho-managed Node over SSH", () => {
	it("prepares a private Node, connects without a second click, and records the working path", async () => {
		missingShellNode();
		const dispose = vi.fn(),
			publish = vi.fn().mockResolvedValue(managedPath);
		fixture.stageNode.mockImplementation(async (_host, _artifact, _archive, _signal, phase) => {
			phase("uploading");
			phase("installing");
			return { node: stagedPath, publish, dispose };
		});
		const result = await connect();
		expect(result).toMatchObject({ state: "connected", preflight: { node: managedPath } });
		expect((await manager.getCatalog()).records[0]?.binding).toMatchObject({
			node: managedPath,
			environmentId: "data",
		});
		expect(fixture.send.mock.calls.map(([, status]) => status?.phase)).toEqual(
			expect.arrayContaining(["preparingNode", "downloadingNode", "uploadingNode", "installingNode"]),
		);
		expect(dispose).toHaveBeenCalled();
	});
	it("reports that the host can be prepared, without downloads, uploads or startup on Detect", async () => {
		missingShellNode();
		const id = await add();
		await expect(manager.preflight(await command(id))).resolves.toBeNull();
		expect(await manager.getStatus()).toMatchObject({
			state: "disconnected",
			nodePreparationNeeded: true,
			detectedTarget: probe.target,
			detectedPlatform: { platform: "linux", arch: "arm64", glibc: "2.35" },
		});
		expect(fixture.download).not.toHaveBeenCalled();
		expect(fixture.stageNode).not.toHaveBeenCalled();
		expect(fixture.connect).not.toHaveBeenCalled();
	});
	it("does not turn a missing system library into a Node download", async () => {
		fixture.probe.mockRejectedValue(
			new Error("REQUIREMENTS: error while loading shared libraries: libatomic.so.1"),
		);
		await expect(connect()).rejects.toThrow("libatomic.so.1");
		expect(await manager.getStatus()).toMatchObject({ state: "error", errorKind: "requirements" });
		expect(fixture.download).not.toHaveBeenCalled();
	});
	it("reuses verified Node without another upload when the shell provides an older version", async () => {
		fixture.probe.mockImplementation(async (_alias, _signal, node) =>
			node
				? { ...probe, node, nodeVersion: "24.1.0", agentDataExists: true }
				: { ...probe, nodeVersion: "20.0.0" },
		);
		fixture.resolveNode.mockResolvedValue(managedPath);
		await expect(connect()).resolves.toMatchObject({ state: "connected", preflight: { node: managedPath } });
		expect(fixture.download).not.toHaveBeenCalled();
		expect(fixture.stageNode).not.toHaveBeenCalled();
	});
	it("refuses a newer remote version before publishing Node or stopping the remote service", async () => {
		missingShellNode();
		fixture.probe.mockImplementation(async (_alias, _signal, node) => {
			if (!node) throw new Error("NODE_REQUIRED: Node unavailable");
			return { ...probe, agentDataExists: true, node, installedReleaseId: "v2.0.0" };
		});
		const publish = vi.fn(),
			dispose = vi.fn();
		fixture.stageNode.mockResolvedValue({ node: stagedPath, publish, dispose });
		await expect(connect()).rejects.toThrow("NEWER_RUNTIME");
		expect(publish).not.toHaveBeenCalled();
		expect(fixture.maintain).not.toHaveBeenCalled();
		expect(dispose).toHaveBeenCalled();
	});
	it("refuses to stage Node when the saved target no longer owns the same environment", async () => {
		await connect();
		await disconnect();
		missingShellNode();
		fixture.host.mockResolvedValue({ ...probe, environmentId: "other-environment" });
		await expect(connect()).rejects.toThrow("identity changed");
		expect(fixture.download).not.toHaveBeenCalled();
		expect(fixture.stageNode).not.toHaveBeenCalled();
	});
	it("does not publish a staged Node that completes after the user cancelled", async () => {
		missingShellNode();
		const pending = deferred<{
			node: string;
			publish: () => Promise<string>;
			dispose: () => Promise<void>;
		}>();
		const publish = vi.fn(),
			dispose = vi.fn();
		fixture.stageNode.mockImplementation((_host, _artifact, _archive, _signal, onPhase) => {
			onPhase("uploading");
			return pending.promise;
		});
		const connecting = connect();
		await vi.waitFor(() => expect(fixture.stageNode).toHaveBeenCalled());
		const cancelling = disconnect();
		await vi.waitFor(async () => expect((await manager.getStatus()).phase).toBe("cancelling"));
		pending.resolve({ node: stagedPath, publish, dispose });
		await Promise.all([connecting, cancelling]);
		expect(publish).not.toHaveBeenCalled();
		expect(dispose).toHaveBeenCalled();
		expect(fixture.connect).not.toHaveBeenCalled();
		expect(await manager.getStatus()).toMatchObject({ state: "disconnected", cancelledUncertain: true });
	});
});

describe("saved SSH intent and identity", () => {
	it("saves an unbound bookmark without running SSH, then commits its stable identity", async () => {
		const id = await add();
		expect(fixture.probe).not.toHaveBeenCalled();
		expect((await manager.getCatalog()).records[0]).not.toHaveProperty("binding");
		const ready = await manager.connect(await command(id));
		expect(ready).toMatchObject({
			state: "connected",
			connectionId: id,
			environment: { connectionId: id, environmentId: "data" },
		});
		expect((await manager.getCatalog()).lastSuccessfulConnectionId).toBe(id);
	});
	it("rejects stale and duplicate additions without changing the existing record's status", async () => {
		await connect();
		const status = await manager.getStatus(),
			catalog = await manager.getCatalog();
		const request = {
			epoch: catalog.epoch,
			generation: status.generation ?? 0,
			catalogRevision: catalog.revision,
			alias: "other",
		};
		await manager.add(request);
		const updated = await manager.getStatus();
		expect(updated.revision).toBeGreaterThan(status.revision);
		expect(updated.connections?.[status.connectionId!]).toEqual(status.connections?.[status.connectionId!]);
		await expect(manager.add(request)).rejects.toThrow();
		expect((await manager.getCatalog()).records).toHaveLength(2);
	});
	it("drains a pending catalog write during shutdown and refuses a later addition", async () => {
		const { epoch, revision } = await manager.getCatalog();
		const entered = deferred<void>(),
			gate = deferred<void>();
		const write = JsonStore.prototype.write;
		const writes = vi.spyOn(JsonStore.prototype, "write").mockImplementationOnce(async function (
			this: JsonStore<unknown>,
			value,
		) {
			entered.resolve();
			await gate.promise;
			return write.call(this, value);
		});
		const adding = manager.add({ epoch, generation: 0, catalogRevision: revision, alias: "dev" });
		await entered.promise;
		const finished = vi.fn();
		const shutdown = manager.shutdown().then(finished);
		const lateResult = vi.fn();
		const late = manager
			.add({ epoch, generation: 0, catalogRevision: revision + 1, alias: "late" })
			.then(lateResult, lateResult);
		try {
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(finished).not.toHaveBeenCalled();
			expect(lateResult).toHaveBeenCalledWith(
				expect.objectContaining({ message: "SSH connections are shutting down" }),
			);
		} finally {
			gate.resolve();
			await Promise.all([adding, late, shutdown]);
		}
		expect(writes).toHaveBeenCalledOnce();
		const disk = JSON.parse(await readFile(`${fixture.directory}/remote-connection.json`, "utf8"));
		expect(disk.records).toEqual([expect.objectContaining({ alias: "dev" })]);
	});
	it("refuses a changed preflight data identity without opening a transport", async () => {
		await connect();
		await disconnect();
		fixture.connect.mockClear();
		fixture.probe.mockResolvedValue({ ...probe, environmentId: undefined });
		await expect(connect()).rejects.toThrow("identity changed");
		expect(fixture.connect).not.toHaveBeenCalled();
		expect((await manager.getStatus()).errorKind).toBe("identity");
	});
	it("rejects changed effective SSH targets and handshake identities", async () => {
		await connect();
		await disconnect();
		fixture.connect.mockClear();
		fixture.probe.mockResolvedValue({ ...probe, target: { ...probe.target, hostname: "new-host" } });
		await expect(connect()).rejects.toThrow("identity changed");
		expect(fixture.connect).not.toHaveBeenCalled();
		fixture.probe.mockResolvedValue(probe);
		fixture.connect.mockResolvedValueOnce({
			info: { uid: 1, environmentId: "data", canonicalAgentDir: probe.agentDir },
			disconnect: fixture.close,
		});
		await expect(connect()).rejects.toThrow("identity changed");
	});
	it("does not default corrupted JSON or unknown versions to an empty catalog", async () => {
		await writeFile(`${fixture.directory}/remote-connection.json`, "{broken");
		expect(await manager.getCatalog()).toMatchObject({ errorKind: "corrupted" });
		expect(await manager.getStatus()).toMatchObject({ state: "error" });
		manager.startAutoConnect(async () => {});
		await Promise.resolve();
		expect(fixture.probe).not.toHaveBeenCalled();
	});
	it("requires a separate effective target confirmation for legacy bindings", async () => {
		await writeFile(
			`${fixture.directory}/remote-connection.json`,
			JSON.stringify({
				connectionId: "old",
				alias: "dev",
				environmentId: "data",
				uid: 1000,
				canonicalAgentDir: probe.agentDir,
				node: probe.node,
			}),
		);
		const status = await connect();
		expect(status.targetConfirmation?.target).toEqual(probe.target);
		expect(fixture.connect).not.toHaveBeenCalled();
		await manager.confirmTarget({ ...(await command()), token: status.targetConfirmation?.token ?? "" });
		expect((await manager.getStatus()).environment?.connectionId).toBe("old");
	});
	it.each(["data", "changed"])(
		"requires the old target confirmation before a new alias can maintain a legacy binding (%s)",
		async (environmentId) => {
			await writeFile(
				`${fixture.directory}/remote-connection.json`,
				JSON.stringify({
					connectionId: "old",
					alias: "dev",
					environmentId: "data",
					uid: 1000,
					canonicalAgentDir: probe.agentDir,
					node: probe.node,
				}),
			);
			const id = await add("new-alias");
			fixture.resolveTarget.mockResolvedValue(probe.target);
			fixture.probe.mockResolvedValue({ ...probe, environmentId, installedReleaseId: "v0.9.0" });
			await expect(manager.connect(await command(id))).rejects.toThrow("identity confirmation");
			expect(fixture.resolveTarget).toHaveBeenCalledWith("dev", expect.any(AbortSignal));
			expect(fixture.maintain).not.toHaveBeenCalled();
			expect(fixture.download).not.toHaveBeenCalled();
			expect(fixture.install).not.toHaveBeenCalled();
		},
	);
	it("lets legacy bookmarks for the same target confirm their addresses without blocking each other", async () => {
		const binding = {
			environmentId: "data",
			uid: probe.uid,
			canonicalAgentDir: probe.agentDir,
			node: probe.node,
		};
		await writeFile(
			`${fixture.directory}/remote-connection.json`,
			JSON.stringify({
				version: 2,
				catalogRevision: 0,
				lastSuccessfulConnectionId: "one",
				records: [
					{ connectionId: "one", alias: "dev", revision: 0, binding },
					{ connectionId: "two", alias: "backup", revision: 0, binding },
				],
			}),
		);
		fixture.resolveTarget.mockResolvedValue(probe.target);
		for (const id of ["one", "two"]) {
			const status = await manager.connect(await command(id));
			expect(status.targetConfirmation?.target).toEqual(probe.target);
			await manager.confirmTarget({ ...(await command(id)), token: status.targetConfirmation?.token ?? "" });
			expect((await manager.getStatus()).state).toBe("connected");
			await disconnect();
		}
		const catalog = await manager.getCatalog();
		expect(catalog.records.map((record) => record.binding?.target)).toEqual([probe.target, probe.target]);
	});
	it("does not block a different effective target because another legacy bookmark lacks an address", async () => {
		await writeFile(
			`${fixture.directory}/remote-connection.json`,
			JSON.stringify({
				connectionId: "old",
				alias: "dev",
				environmentId: "legacy-data",
				uid: 1000,
				canonicalAgentDir: probe.agentDir,
				node: probe.node,
			}),
		);
		const id = await add("other-server");
		fixture.resolveTarget.mockResolvedValue({ ...probe.target, hostname: "old-server" });
		expect((await manager.connect(await command(id))).state).toBe("connected");
		expect(fixture.resolveTarget).toHaveBeenCalledWith("dev", expect.any(AbortSignal));
	});
	it("rejects a late success after a cancellation without changing the last-success pointer", async () => {
		const wait = deferred<unknown>();
		fixture.connect.mockImplementationOnce(() => wait.promise);
		const id = await add(),
			initial = await command(id);
		const connecting = manager.connect(initial);
		await vi.waitFor(() => expect(fixture.connect).toHaveBeenCalled());
		let cancelled = false;
		const cancellation = disconnect().then(() => {
			cancelled = true;
		});
		try {
			await vi.waitFor(async () => expect(await manager.getStatus()).toMatchObject({ phase: "cancelling" }));
			expect(cancelled).toBe(false);
			await expect(manager.connect(await command(id))).rejects.toThrow();
		} finally {
			wait.resolve({
				info: {
					instanceId: "late",
					environmentId: "data",
					uid: probe.uid,
					canonicalAgentDir: probe.agentDir,
				},
				disconnect: fixture.close,
			});
			await connecting;
			await cancellation;
		}
		expect((await manager.getCatalog()).lastSuccessfulConnectionId).toBeNull();
		expect((await manager.getStatus()).state).toBe("disconnected");
	});
	it("waits for an earlier successful commit before acknowledging cancellation", async () => {
		const id = await add(),
			gate = deferred<void>(),
			original = JsonStore.prototype.write;
		const entered = deferred<void>();
		vi.spyOn(JsonStore.prototype, "write").mockImplementationOnce(async function (
			this: JsonStore<unknown>,
			value,
		) {
			entered.resolve();
			await gate.promise;
			return original.call(this, value);
		});
		const pending = manager.connect(await command(id));
		await entered.promise;
		let cancelled = false;
		const cancel = manager.disconnect(await command()).then(() => {
			cancelled = true;
		});
		await Promise.resolve();
		expect(cancelled).toBe(false);
		gate.resolve();
		await pending;
		await cancel;
		expect((await manager.getCatalog()).lastSuccessfulConnectionId).toBe(id);
		expect((await manager.getStatus()).state).toBe("disconnected");
	});
	it("keeps the previous successful connection when the new bridge closes during its catalog write", async () => {
		const previous = await connect();
		await disconnect();
		const id = await add("other"),
			gate = deferred<void>(),
			entered = deferred<void>();
		const original = JsonStore.prototype.write;
		vi.spyOn(JsonStore.prototype, "write").mockImplementationOnce(async function (
			this: JsonStore<unknown>,
			value,
		) {
			entered.resolve();
			await gate.promise;
			return original.call(this, value);
		});
		const connecting = manager.connect(await command(id));
		await entered.promise;
		const call = fixture.connect.mock.calls.at(-1);
		assert(call);
		call[1].onClose();
		gate.resolve();
		await expect(connecting).rejects.toThrow("cancelled");
		expect((await manager.getStatus()).state).toBe("error");
		expect((await manager.getCatalog()).lastSuccessfulConnectionId).toBe(previous.connectionId);
	});
	it("cleans the ready route and notifications if saving the successful connection fails", async () => {
		const previous = await connect();
		await disconnect();
		const id = await add("other"),
			original = JsonStore.prototype.write;
		fixture.detach.mockClear();
		fixture.detachNotices.mockClear();
		vi.spyOn(JsonStore.prototype, "write")
			.mockImplementationOnce(original)
			.mockRejectedValueOnce(new Error("success record write failed"));
		await expect(manager.connect(await command(id))).rejects.toThrow("success record write failed");
		expect((await manager.getStatus()).state).toBe("error");
		expect((await manager.getCatalog()).lastSuccessfulConnectionId).toBe(previous.connectionId);
		expect(fixture.detach).toHaveBeenCalledOnce();
		expect(fixture.detachNotices).toHaveBeenCalledWith({
			kind: "ssh",
			connectionId: id,
			environmentId: "data",
		});
		expect((await manager.connect(await command(id))).state).toBe("connected");
	});
	it("does not attach an executable route when the binding write fails", async () => {
		const id = await add();
		vi.spyOn(JsonStore.prototype, "write").mockRejectedValueOnce(new Error("disk full"));
		await expect(manager.connect(await command(id))).rejects.toThrow("disk full");
		expect(fixture.attach).not.toHaveBeenCalled();
		expect(fixture.close).toHaveBeenCalled();
	});
});

function distinctHosts() {
	const other = { ...probe, environmentId: "data-b", target: { ...probe.target, hostname: "server-b" } };
	fixture.probe.mockImplementation(async (alias: string) => ({
		...(alias === "dev" ? probe : other),
		alias,
	}));
	return other;
}

async function recordStatus(id: string) {
	const status = (await manager.getStatus()).connections?.[id];
	assert(status);
	return status;
}

function exportFrom(status: RemoteConnectionStatus) {
	assert(status.environment);
	return environmentRouter.invoke(
		CHANNEL_TABLE.exportSession.channel,
		environmentInvocation(status.environment, { sessionId: "same", format: "jsonl" }),
	);
}

const statusEvents = () =>
	fixture.send.mock.calls
		.filter(([channel]) => channel === SUBSCRIPTION_TABLE.onRemoteConnectionStatus.channel)
		.map(([, status]) => status as RemoteConnectionStatus);

describe("multiple SSH connections", () => {
	it("routes identical session IDs to both hosts and ignores old callbacks after reconnecting only A", async () => {
		distinctHosts();
		const a = await add(),
			b = await add("other");
		const catalog = await manager.getCatalog();
		const initial = await manager.getStatus();
		expect(initial.connections?.[a]).toMatchObject({ state: "disconnected", generation: 0 });
		expect(initial.connections?.[b]).toMatchObject({ state: "disconnected", generation: 0 });
		const bCommand = await command(b);
		await manager.connect(await command(a));
		const aReady = await recordStatus(a);
		const both = await manager.connect(bCommand);
		const bReady = await recordStatus(b);
		expect(both.connections).toEqual({ [a]: aReady, [b]: bReady });
		expect(both.epoch).toBe(catalog.epoch);
		const aLink = await fixture.connect.mock.results[0]?.value;
		const bLink = await fixture.connect.mock.results[1]?.value;
		const originalA = fixture.connect.mock.calls[0]?.[1];
		assert(originalA);
		const resultA = deferred<string>();
		aLink.invoke.mockImplementationOnce(() => resultA.promise);
		bLink.invoke.mockResolvedValue("B");
		const pending = exportFrom(aReady);
		await expect(exportFrom(bReady)).resolves.toBe("B");
		resultA.resolve("A");
		await expect(pending).resolves.toBe("A");

		const lateA = deferred<string>(),
			stableB = deferred<string>();
		aLink.invoke.mockImplementationOnce(() => lateA.promise);
		bLink.invoke.mockImplementationOnce(() => stableB.promise);
		const staleRead = expect(exportFrom(aReady)).rejects.toThrow("Remote connection changed");
		const healthyRead = expect(exportFrom(bReady)).resolves.toBe("B still in flight");
		originalA.onClose();
		expect(() => exportFrom(aReady)).toThrow("not attached");
		await expect(exportFrom(bReady)).resolves.toBe("B");
		const cancelled = await manager.disconnect(await command(a));
		expect(cancelled.connections?.[b]).toEqual(bReady);
		await manager.connect(await command(a));
		const aNew = await recordStatus(a);
		const nextLink = await fixture.connect.mock.results[2]?.value;
		nextLink.invoke.mockResolvedValue("A again");
		expect(aNew.generation).toBeGreaterThan(aReady.generation ?? 0);
		originalA.onEvent("onEvent", { sessionId: "same" });
		originalA.onClose();
		expect(fixture.observe).not.toHaveBeenCalled();
		lateA.resolve("old A");
		stableB.resolve("B still in flight");
		await Promise.all([staleRead, healthyRead]);
		await expect(exportFrom(aNew)).resolves.toBe("A again");
		await expect(exportFrom(bReady)).resolves.toBe("B");
		expect(await recordStatus(b)).toEqual(bReady);
		expect(fixture.close).toHaveBeenCalledOnce();
		const events = statusEvents();
		for (const [index, snapshot] of events.entries()) {
			expect(snapshot.revision).toBeGreaterThan(events[index - 1]?.revision ?? 0);
			expect(snapshot.epoch).toBe(catalog.epoch);
			for (const status of Object.values(snapshot.connections ?? {}))
				expect(status).not.toHaveProperty("connections");
		}
	});

	it("keeps the single startup target pending while another host connects manually", async () => {
		distinctHosts();
		const a = await add(),
			b = await add("other"),
			c = await add("untouched");
		await manager.connect(await command(a));
		await manager.shutdown();
		manager = new RemoteConnectionManager();
		fixture.connect.mockClear();
		const inspectA = deferred<SshPreflight>();
		fixture.probe.mockImplementationOnce(() => inspectA.promise);
		const startup = manager.startAutoConnect(async () => {});
		try {
			await vi.waitFor(async () => expect((await recordStatus(a)).state).toBe("connecting"));
			await expect(manager.connect(await command(a))).rejects.toThrow("already being established");
			const ready = await manager.connect(await command(b));
			expect(ready.connections?.[a]?.state).toBe("connecting");
			expect(ready.connections?.[b]?.state).toBe("connected");
			expect(ready.connections?.[c]).toMatchObject({ state: "disconnected", generation: 0 });
		} finally {
			inspectA.resolve(probe);
			await startup;
		}
		expect((await recordStatus(a)).state).toBe("connected");
		expect((await recordStatus(b)).state).toBe("connected");
		expect(fixture.connect.mock.calls.map(([alias]) => alias)).toEqual(["other", "dev"]);
		expect(fixture.probe.mock.calls.some(([alias]) => alias === "untouched")).toBe(false);
	});

	it("exhausts A's own retry budget without resetting it when B connects", async () => {
		distinctHosts();
		const a = await add(),
			b = await add("other");
		const bProbe = (await fixture.probe("other")) as SshPreflight;
		fixture.probe.mockClear();
		fixture.probe.mockImplementation(async (alias: string) => {
			if (alias === "dev") throw new Error("Connection timed out");
			return bProbe;
		});
		vi.useFakeTimers();
		await expect(manager.connect(await command(a))).rejects.toThrow("timed out");
		await vi.advanceTimersByTimeAsync(1000);
		const retryingA = await recordStatus(a);
		expect(retryingA.state).toBe("reconnecting");
		const ready = await manager.connect(await command(b));
		const readyB = await recordStatus(b);
		expect(ready.connections?.[a]).toEqual(retryingA);
		await vi.runAllTimersAsync();
		expect((await recordStatus(a)).state).toBe("error");
		expect(await recordStatus(b)).toEqual(readyB);
		expect(fixture.probe.mock.calls.filter(([alias]) => alias === "dev")).toHaveLength(6);
		expect(fixture.connect.mock.calls.map(([alias]) => alias)).toEqual(["other"]);
		expect(fixture.close).not.toHaveBeenCalled();
	});

	it("targets receipt verification and stop at the correct host even when remote receipt IDs match", async () => {
		distinctHosts();
		const a = await add(),
			b = await add("other");
		await manager.connect(await command(a));
		await manager.connect(await command(b));
		const aReady = await recordStatus(a),
			bReady = await recordStatus(b);
		const aLink = await fixture.connect.mock.results[0]?.value;
		const bLink = await fixture.connect.mock.results[1]?.value;
		const reference = { instanceId: "instance", epoch: 1, sequence: 1 };
		for (const link of [aLink, bLink])
			link.invoke.mockRejectedValueOnce(
				new RemoteMutationUnknownError(reference, "closeSession", Date.now()),
			);
		await expect(routeClose(aReady, "same", false)).rejects.toThrow();
		await expect(routeClose(bReady, "same", false)).rejects.toThrow();
		const [aReceipt] = (await recordStatus(a)).operations ?? [];
		const [bReceipt] = (await recordStatus(b)).operations ?? [];
		assert(aReceipt && bReceipt);
		expect(aReceipt.id).not.toBe(bReceipt.id);
		aLink.queryReceipt = vi.fn().mockResolvedValue({ state: "succeeded" });
		bLink.queryReceipt = vi.fn().mockResolvedValue({ state: "rejected" });
		await expect(manager.checkOperation(aReceipt.id)).resolves.toEqual({ state: "succeeded" });
		expect(aLink.queryReceipt).toHaveBeenCalledExactlyOnceWith(reference);
		expect(bLink.queryReceipt).not.toHaveBeenCalled();

		const stoppingA = deferred<void>();
		aLink.stopService = vi.fn(() => stoppingA.promise);
		bLink.stopService = vi.fn();
		bLink.invoke.mockResolvedValue("B stays online");
		const stopping = manager.stopService(await command(a));
		try {
			await vi.waitFor(async () => expect((await recordStatus(a)).state).toBe("stopping"));
			await expect(exportFrom(bReady)).resolves.toBe("B stays online");
			await expect(manager.checkOperation(bReceipt.id)).resolves.toEqual({ state: "rejected" });
		} finally {
			stoppingA.resolve();
			await stopping;
		}
		expect(bLink.stopService).not.toHaveBeenCalled();
		expect((await recordStatus(a)).serviceStopped).toBe(true);
		await expect(manager.checkOperation(aReceipt.id)).rejects.toThrow("original environment");
		await expect(exportFrom(bReady)).resolves.toBe("B stays online");
	});

	it("retains unknown receipts even if their bridge reports them during or after forgetting the bookmark", async () => {
		distinctHosts();
		const a = await add(),
			b = await add("other");
		await manager.connect(await command(a));
		await manager.connect(await command(b));
		const aReady = await recordStatus(a),
			bReady = await recordStatus(b);
		const aLink = await fixture.connect.mock.results[0]?.value;
		const bLink = await fixture.connect.mock.results[1]?.value;
		const unknown = (sequence: number) =>
			new RemoteMutationUnknownError(
				{ instanceId: "instance", epoch: 1, sequence },
				"closeSession",
				sequence,
			);
		aLink.invoke.mockRejectedValueOnce(unknown(1));
		await expect(routeClose(aReady, "gc-session")).rejects.toThrow();
		const [first] = (await recordStatus(a)).operations ?? [];
		assert(first);
		manager.dismissOperation(first.id);
		expect((await recordStatus(a)).operations).toContainEqual(first);

		const finishQuery = deferred<{ state: "succeeded" }>();
		aLink.queryReceipt = vi.fn(() => finishQuery.promise);
		bLink.queryReceipt = vi.fn();
		const checking = expect(manager.checkOperation(first.id)).resolves.toEqual({ state: "unknown" });
		const duringClose = deferred<void>(),
			afterClose = deferred<void>(),
			closed = deferred<void>();
		aLink.invoke
			.mockImplementationOnce(() =>
				duringClose.promise.then(() => {
					throw unknown(2);
				}),
			)
			.mockImplementationOnce(() =>
				afterClose.promise.then(() => {
					throw unknown(3);
				}),
			);
		const duringRequest = expect(routeClose(aReady, "during", false)).rejects.toThrow();
		const afterRequest = expect(routeClose(aReady, "after", false)).rejects.toThrow();
		const record = (await manager.getCatalog()).records.find((record) => record.connectionId === a);
		assert(record);
		fixture.close.mockImplementationOnce(() => closed.promise);
		const forgetting = manager.forget({ ...(await command(a)), recordRevision: record.revision });
		try {
			await vi.waitFor(async () => expect((await recordStatus(a)).phase).toBe("cancelling"));
			duringClose.resolve();
			await duringRequest;
		} finally {
			duringClose.resolve();
			closed.resolve();
			await forgetting;
			afterClose.resolve();
			finishQuery.resolve({ state: "succeeded" });
		}
		await afterRequest;
		await checking;
		const status = await manager.getStatus();
		expect(status.connections).toEqual({ [b]: bReady });
		expect(status.operations?.map(({ operation }) => operation.sequence)).toEqual([1, 2, 3]);
		expect(
			status.operations?.every(
				({ environment }) => environment.kind === "ssh" && environment.connectionId === a,
			),
		).toBe(true);
		for (const { id } of status.operations ?? []) {
			await expect(manager.checkOperation(id)).resolves.toEqual({ state: "unknown" });
			manager.dismissOperation(id);
		}
		expect(await manager.getStatus()).toMatchObject({ operations: [] });
		expect(bLink.queryReceipt).not.toHaveBeenCalled();
	});

	it("bounds archived receipts across forgotten bookmarks and reports truncation", async () => {
		distinctHosts();
		for (const [index, alias] of ["dev", "other"].entries()) {
			const status = await connect(alias);
			const target = await fixture.connect.mock.results[index]?.value;
			for (let offset = 0; offset < 65; offset++) {
				const sequence = index * 65 + offset;
				target.invoke.mockRejectedValueOnce(
					new RemoteMutationUnknownError(
						{ instanceId: "instance", epoch: 1, sequence },
						"closeSession",
						sequence,
					),
				);
				await expect(routeClose(status, "same", false)).rejects.toThrow();
			}
			const [bookmark] = (await manager.getCatalog()).records;
			assert(bookmark);
			await manager.forget({ ...(await command(bookmark.connectionId)), recordRevision: bookmark.revision });
		}
		const status = await manager.getStatus();
		expect(status.connections).toEqual({});
		expect(status.operationsTruncated).toBe(true);
		expect(status.operations).toHaveLength(128);
		expect(status.operations?.[0]?.operation.sequence).toBe(2);
	});

	it("holds verified owner exclusivity during maintenance even through another address", async () => {
		const a = await add(),
			b = await add("other");
		fixture.probe.mockImplementation(async (alias: string) =>
			alias === "dev"
				? { ...probe, installedReleaseId: "v0.9.0" }
				: { ...probe, alias, target: { ...probe.target, hostname: "alternate-address" } },
		);
		const archive = deferred<string>();
		fixture.download.mockImplementationOnce(() => archive.promise);
		const upgrading = manager.connect(await command(a));
		try {
			await vi.waitFor(() => expect(fixture.download).toHaveBeenCalledOnce());
			await expect(manager.connect(await command(b))).rejects.toThrow("already owned");
			expect(fixture.connect).not.toHaveBeenCalled();
		} finally {
			const cancellation = manager.disconnect(await command(a));
			await vi.waitFor(async () => expect((await recordStatus(a)).phase).toBe("cancelling"));
			archive.resolve("/isolated/archive");
			await Promise.all([upgrading, cancellation]);
		}
		await manager.connect(await command(b));
		expect((await recordStatus(b)).state).toBe("connected");
		expect(fixture.install).not.toHaveBeenCalled();
	});

	it("refuses a second alias until the original owner explicitly disconnects", async () => {
		const a = await connect();
		assert(a.connectionId);
		const b = await add("other");
		await expect(manager.connect(await command(b))).rejects.toThrow();
		expect(await recordStatus(a.connectionId)).toMatchObject({
			state: "connected",
			environment: a.environment,
		});
		await manager.disconnect(await command(a.connectionId));
		await manager.connect(await command(b));
		expect(await recordStatus(b)).toMatchObject({ state: "connected" });
		expect(fixture.stop).not.toHaveBeenCalled();
	});
	it("a failed connect does not drop another host or replace the last successful record", async () => {
		const a = await connect(),
			b = await add("other");
		assert(a.connectionId);
		fixture.probe.mockRejectedValueOnce(new Error("Permission denied"));
		await expect(manager.connect(await command(b))).rejects.toThrow();
		expect(await recordStatus(a.connectionId)).toMatchObject({ state: "connected" });
		expect(await recordStatus(b)).toMatchObject({ state: "error" });
		expect((await manager.getCatalog()).lastSuccessfulConnectionId).toBe(a.connectionId);
	});
	it("reconnect opens a new transport and rejects a previously captured disconnect", async () => {
		await connect();
		const old = await command();
		await manager.reconnect(old);
		expect(fixture.connect).toHaveBeenCalledTimes(2);
		await expect(manager.disconnect(old)).rejects.toThrow("changed");
	});
	it("removing another record does not disconnect the current host, removing the last pointer clears it", async () => {
		const a = await connect(),
			b = await add("other");
		await manager.forget({ ...(await command(b)), recordRevision: 0 });
		expect((await manager.getStatus()).state).toBe("connected");
		const record = (await manager.getCatalog()).records[0]!;
		await manager.forget({ ...(await command(a.connectionId)), recordRevision: record.revision });
		expect((await manager.getCatalog()).lastSuccessfulConnectionId).toBeNull();
		expect(fixture.stop).not.toHaveBeenCalled();
	});
	it("forwards only current live events with a desktop generation boundary", async () => {
		await connect();
		const status = await manager.getStatus();
		expect(fixture.attach).toHaveBeenCalledExactlyOnceWith(status.environment, expect.anything(), {
			epoch: status.epoch,
			generation: status.generation,
		});
		const options = fixture.connect.mock.calls[0]![1];
		options.onEvent("onEvent", { sessionId: "one", event: { type: "agent_start" } });
		expect(fixture.observe).toHaveBeenCalledTimes(1);
		expect(fixture.send).toHaveBeenCalledWith("pi:event", expect.anything(), status.environment, {
			epoch: status.epoch,
			generation: status.generation,
		});
		await disconnect();
		options.onEvent("onEvent", { sessionId: "old" });
		expect(fixture.observe).toHaveBeenCalledTimes(1);
	});
	it("waits for the old local bridge when an unexpected stream close precedes process exit", async () => {
		await connect();
		const exited = deferred<void>();
		fixture.close.mockImplementationOnce(() => exited.promise);
		fixture.connect.mock.calls[0]![1].onClose();
		let complete = false;
		const cancellation = disconnect().then(() => {
			complete = true;
		});
		try {
			await vi.waitFor(async () => expect(await manager.getStatus()).toMatchObject({ phase: "cancelling" }));
			expect(complete).toBe(false);
			await expect(manager.connect(await command())).rejects.toThrow();
		} finally {
			exited.resolve();
			await cancellation;
		}
		expect((await manager.getStatus()).state).toBe("disconnected");
	});

	function routeClose(status: Awaited<ReturnType<typeof connect>>, sessionId: string, gc = true) {
		return environmentRouter.invoke(
			CHANNEL_TABLE.closeSession.channel,
			environmentInvocation(
				status.environment!,
				{
					sessionId,
					...(gc && { intent: "gc", boundary: { epoch: status.epoch, generation: status.generation } }),
				},
				gc ? undefined : { epoch: status.epoch!, generation: status.generation! },
			),
		);
	}

	it("does not replay an uncertain GC close after a fresh renderer request or a same-runtime reconnect", async () => {
		const status = await connect();
		const target = await fixture.connect.mock.results[0]!.value;
		const operation = { instanceId: "instance", epoch: 1, sequence: 1 };
		target.invoke
			.mockResolvedValue({ closed: true })
			.mockRejectedValueOnce(new RemoteMutationUnknownError(operation, "closeSession", Date.now()));
		await expect(routeClose(status, "one")).rejects.toThrow("instance:1:1");
		await expect(routeClose(await manager.getStatus(), "one")).resolves.toEqual({ closed: false });
		await expect(routeClose(status, "two")).resolves.toEqual({ closed: true });
		target.invoke.mockResolvedValueOnce({ closed: false });
		await expect(routeClose(status, "one", false)).resolves.toEqual({ closed: false });
		expect(target.invoke).toHaveBeenLastCalledWith("closeSession", { sessionId: "one" });

		const reconnected = await manager.reconnect(await command());
		const next = await fixture.connect.mock.results[1]!.value;
		next.invoke.mockResolvedValue({ closed: true });
		next.queryReceipt = vi
			.fn()
			.mockResolvedValueOnce({ state: "expired" })
			.mockResolvedValueOnce({ state: "rejected", error: "not run" });
		const [record] = (await manager.getStatus()).operations ?? [];
		assert(record);
		manager.dismissOperation(record.id);
		expect((await manager.getStatus()).operations).toHaveLength(1);
		await manager.checkOperation(record.id);
		manager.dismissOperation(record.id);
		expect((await manager.getStatus()).operations).toHaveLength(1);
		await expect(routeClose(reconnected, "one")).resolves.toEqual({ closed: false });
		expect(next.invoke).not.toHaveBeenCalled();
		await manager.checkOperation(record.id);
		expect(next.queryReceipt).toHaveBeenCalledWith(operation);
		manager.dismissOperation(record.id);
		expect((await manager.getStatus()).operations).toHaveLength(0);
		await expect(routeClose(reconnected, "one")).resolves.toEqual({ closed: true });
	});

	it.each(["instance changed", "session absent"] as const)(
		"allows GC again after authoritative evidence that the %s",
		async (evidence) => {
			const status = await connect();
			const target = await fixture.connect.mock.results[0]!.value;
			target.invoke.mockRejectedValueOnce(
				new RemoteMutationUnknownError(
					{ instanceId: "instance", epoch: 1, sequence: 1 },
					"closeSession",
					Date.now(),
				),
			);
			await expect(routeClose(status, "one")).rejects.toThrow();
			const [record] = (await manager.getStatus()).operations ?? [];
			assert(record);

			if (evidence === "instance changed") {
				fixture.connect.mockResolvedValueOnce({ ...target, info: { ...target.info, instanceId: "new" } });
				await manager.reconnect(await command());
			} else {
				target.invoke.mockResolvedValueOnce([]);
				await environmentRouter.invoke(
					CHANNEL_TABLE.getLoadedSessions.channel,
					environmentInvocation(status.environment!, undefined),
				);
			}

			manager.dismissOperation(record.id);
			expect((await manager.getStatus()).operations).toHaveLength(0);
			target.invoke.mockResolvedValue({ closed: true });
			await expect(routeClose(await manager.getStatus(), "one")).resolves.toEqual({ closed: true });
		},
	);

	it("retains the GC veto when legacy receipts fill the bounded history", async () => {
		const status = await connect();
		const target = await fixture.connect.mock.results[0]!.value;
		target.invoke.mockRejectedValueOnce(
			new RemoteMutationUnknownError(
				{ instanceId: "instance", epoch: 1, sequence: 1 },
				"closeSession",
				Date.now(),
			),
		);
		await expect(routeClose(status, "one")).rejects.toThrow();
		for (let sequence = 2; sequence <= 129; sequence++) {
			target.invoke.mockRejectedValueOnce(
				new RemoteMutationUnknownError(
					{ instanceId: "instance", epoch: 1, sequence },
					"closeSession",
					Date.now(),
				),
			);
			await expect(routeClose(status, "two", false)).rejects.toThrow();
		}
		const { operations, operationsTruncated } = await manager.getStatus();
		expect(operations).toHaveLength(128);
		expect(operationsTruncated).toBe(true);
		expect(operations?.map(({ operation }) => operation.sequence)).toContain(1);
		expect(operations?.map(({ operation }) => operation.sequence)).not.toContain(2);
		await expect(routeClose(status, "one")).resolves.toEqual({ closed: false });
	});

	it.each(["dismissed", "evicted"])(
		"does not revive uncertain operations that were %s after a late receipt",
		async (reason) => {
			await connect();
			const connected = fixture.connect.mock.results[0];
			const attached = fixture.attach.mock.calls[0];
			assert(connected?.type === "return" && attached);
			const target = await connected.value;
			const executor = attached[1];
			const { RemoteMutationUnknownError } = await import("../../../backend/src/runtime/client");
			const track = async (sequence: number) => {
				target.invoke.mockRejectedValueOnce(
					new RemoteMutationUnknownError(
						{ instanceId: "instance", epoch: 1, sequence },
						"createSession",
						Date.now(),
					),
				);
				await expect(executor.invoke("createSession", {})).rejects.toThrow();
			};
			await track(1);
			const operation = (await manager.getStatus()).operations?.[0];
			assert(operation);
			const receipt = deferred<{ state: "succeeded" }>();
			target.queryReceipt = vi.fn(() => receipt.promise);
			const checking = manager.checkOperation(operation.id);
			await vi.waitFor(() => expect(target.queryReceipt).toHaveBeenCalled());
			if (reason === "dismissed") manager.dismissOperation(operation.id);
			else for (let sequence = 2; sequence <= 129; sequence++) await track(sequence);
			receipt.resolve({ state: "succeeded" });
			await checking;
			const operations = (await manager.getStatus()).operations ?? [];
			expect(operations.some((item) => item.id === operation.id)).toBe(false);
			expect(operations).toHaveLength(reason === "dismissed" ? 0 : 128);
		},
	);

	it("derives auth maintenance instructions from the original identity, not the last connected alias", async () => {
		distinctHosts();
		const ready = await connect();
		const original = ready.environment!;
		const b = await add("other");
		await manager.connect(await command(b));
		expect((await manager.authGuide(original)).sshCommand).toBe("ssh dev");
		await expect(manager.authGuide({ ...original, environmentId: "different" })).rejects.toThrow(
			"this environment",
		);
	});
});

describe("automatic runtime upgrades", () => {
	it("does not let a new alias bypass the identity bound to the same effective target", async () => {
		await connect();
		await disconnect();
		const alias = await add("new-alias");
		fixture.probe.mockResolvedValue({
			...probe,
			installedReleaseId: "v0.6.10",
			environmentId: "replaced-data",
			serviceState: "running",
			service: { ...runtimeInfo("v0.6.10"), environmentId: "replaced-data" },
		});
		await expect(manager.connect(await command(alias))).rejects.toThrow("identity changed");
		expect(fixture.maintain).not.toHaveBeenCalled();
		expect(fixture.install).not.toHaveBeenCalled();
	});
	it("refuses inconsistent running version metadata before stopping or replacing the service", async () => {
		const id = await add();
		fixture.probe.mockResolvedValue({
			...probe,
			serviceState: "running",
			installedReleaseId: "v0.6.10",
			service: { ...runtimeInfo("v0.6.10"), runtimeVersion: "2.0.0" },
		});
		await expect(manager.connect(await command(id))).rejects.toThrow("Incompatible runtime release identity");
		expect(fixture.download).not.toHaveBeenCalled();
		expect(fixture.maintain).not.toHaveBeenCalled();
		expect(fixture.selectRelease).not.toHaveBeenCalled();
		expect(fixture.install).not.toHaveBeenCalled();
	});
	it("does not replace different release identities with equal SemVer precedence", async () => {
		fixture.probe.mockResolvedValue({ ...probe, installedReleaseId: "v1.0.0+private" });
		await expect(connect()).rejects.toThrow("release identity");
		expect(fixture.download).not.toHaveBeenCalled();
		expect(fixture.install).not.toHaveBeenCalled();
	});
	it("retains stop uncertainty when cancelling after a maintenance stop was dispatched", async () => {
		fixture.probe.mockResolvedValue({
			...probe,
			installedReleaseId: "v0.6.10",
			serviceState: "running",
			service: runtimeInfo("v0.6.10"),
		});
		fixture.maintain.mockImplementationOnce(
			async (_probe, signal) =>
				new Promise((_resolve, reject) => {
					signal.addEventListener("abort", () => reject(new Error("SSH connection cancelled")), {
						once: true,
					});
				}),
		);
		const updating = connect();
		await vi.waitFor(() => expect(fixture.maintain).toHaveBeenCalled());
		await disconnect();
		await updating;
		expect(await manager.getStatus()).toMatchObject({
			state: "disconnected",
			stopUnconfirmed: true,
			cancelledUncertain: true,
		});
	});
	it("ignores late installer phase events after cancellation", async () => {
		fixture.probe.mockResolvedValue({ ...probe, installed: false, installedReleaseId: undefined });
		const gate = deferred<void>();
		let reportPhase!: (phase: "uploading" | "installing") => void;
		fixture.install.mockImplementationOnce(async (_probe, _archive, _metadata, _signal, onPhase) => {
			reportPhase = onPhase;
			await gate.promise;
		});
		const installing = connect();
		await vi.waitFor(() => expect(fixture.install).toHaveBeenCalled());
		const cancellation = disconnect();
		await vi.waitFor(async () => expect((await manager.getStatus()).phase).toBe("cancelling"));
		try {
			expect(() => reportPhase("installing")).not.toThrow();
		} finally {
			gate.resolve();
			await Promise.all([installing, cancellation]);
		}
		expect((await manager.getStatus()).state).toBe("disconnected");
	});
	it("does not restart even a matching version while an earlier stop is unconfirmed", async () => {
		await connect();
		fixture.stop.mockRejectedValueOnce(new Error("stop acknowledgement lost"));
		await expect(manager.stopService(await command())).rejects.toThrow();
		fixture.connect.mockClear();
		fixture.probe.mockResolvedValue({ ...probe, ownerReleased: false });
		await expect(connect()).rejects.toThrow("unconfirmed");
		expect(fixture.connect).not.toHaveBeenCalled();
	});
	it("upgrades an incompatible running runtime without a business connection to the old version", async () => {
		fixture.probe.mockResolvedValue({
			...probe,
			installedReleaseId: "v0.6.10",
			serviceState: "running",
			service: { ...runtimeInfo("v0.6.10"), methods: [], subscriptions: [] },
		});
		const ready = await connect();
		expect(ready.state).toBe("connected");
		expect(fixture.maintain).toHaveBeenCalled();
		expect(fixture.connect.mock.calls[0]?.[1].expectedReleaseId).toBe("v1.0.0");
		const phases = fixture.send.mock.calls.map(([, status]) => status.phase).filter(Boolean);
		expect(phases).toContain("stoppingService");
	});
	it.each([
		{ ...probe, installedReleaseId: "v2.0.0" },
		{ ...probe, serviceState: "running" as const, service: runtimeInfo("v2.0.0") },
		{
			...probe,
			installedReleaseId: "v2.0.0",
			serviceState: "running" as const,
			service: runtimeInfo("v0.6.10"),
		},
	])(
		"preserves newer remote versions without downloading, stopping or selecting: case %#",
		async (remote) => {
			fixture.probe.mockResolvedValue(remote);
			await expect(connect()).rejects.toThrow("NEWER_RUNTIME");
			const status = await manager.getStatus();
			expect(status).toMatchObject({
				state: "error",
				errorKind: "newerRuntime",
				failedPhase: "checkingVersion",
			});
			assert(status.connectionId);
			expect(status.failures?.[status.connectionId]?.errorKind).toBe("newerRuntime");
			expect(fixture.download).not.toHaveBeenCalled();
			expect(fixture.inspectRelease).not.toHaveBeenCalled();
			expect(fixture.maintain).not.toHaveBeenCalled();
			expect(fixture.selectRelease).not.toHaveBeenCalled();
			expect(fixture.connect).not.toHaveBeenCalled();
		},
	);
	it("selects an existing verified target without downloading or uploading", async () => {
		fixture.probe.mockResolvedValue({ ...probe, installedReleaseId: "v0.6.10" });
		fixture.inspectRelease.mockResolvedValue(true);
		fixture.selectRelease.mockImplementation(async () => {
			fixture.probe.mockResolvedValue(probe);
			return true;
		});
		expect((await connect()).state).toBe("connected");
		expect(fixture.download).not.toHaveBeenCalled();
		expect(fixture.install).not.toHaveBeenCalled();
	});
	it("installs over a stale socket once the owner lock is released", async () => {
		fixture.probe.mockResolvedValue({
			...probe,
			installedReleaseId: "v0.6.10",
			serviceState: "unreachable",
			ownerReleased: true,
		});
		expect((await connect()).state).toBe("connected");
		expect(fixture.maintain).not.toHaveBeenCalled();
		expect(fixture.install).toHaveBeenCalled();
	});
	it("refuses a stale socket while the owner lock is still held", async () => {
		fixture.probe.mockResolvedValue({
			...probe,
			installedReleaseId: "v0.6.10",
			serviceState: "unreachable",
			ownerReleased: false,
		});
		fixture.inspectRelease.mockResolvedValue(true);
		await expect(connect()).rejects.toThrow("may be active but unreachable");
		expect(await manager.getStatus()).toMatchObject({
			state: "error",
			errorKind: "other",
			failedPhase: "preparing",
		});
		expect(fixture.selectRelease).not.toHaveBeenCalled();
		expect(fixture.install).not.toHaveBeenCalled();
	});
	it("rechecks a concurrently upgraded target after download without stopping it", async () => {
		fixture.probe.mockResolvedValue({
			...probe,
			installedReleaseId: "v0.6.10",
			serviceState: "running",
			service: runtimeInfo("v0.6.10"),
		});
		fixture.download.mockImplementationOnce(async () => {
			fixture.probe.mockResolvedValue({
				...probe,
				installedReleaseId: "v2.0.0",
				serviceState: "running",
				service: runtimeInfo("v2.0.0"),
			});
			return "/isolated/archive";
		});
		await expect(connect()).rejects.toThrow("NEWER_RUNTIME");
		expect(fixture.maintain).not.toHaveBeenCalled();
		expect(fixture.install).not.toHaveBeenCalled();
	});
	it("re-evaluates a changed service instance instead of stopping its replacement", async () => {
		fixture.probe.mockResolvedValue({
			...probe,
			installedReleaseId: "v0.6.10",
			serviceState: "running",
			service: runtimeInfo("v0.6.10"),
		});
		fixture.maintain.mockImplementationOnce(async () => {
			fixture.probe.mockResolvedValue({
				...probe,
				serviceState: "running",
				service: { ...runtimeInfo(), instanceId: "replacement" },
			});
			return "changed";
		});
		expect((await connect()).state).toBe("connected");
		expect(fixture.maintain).toHaveBeenCalledTimes(1);
		expect(fixture.install).not.toHaveBeenCalled();
	});
	it("keeps a failed connection's diagnostics while connecting another server", async () => {
		const first = await add();
		const second = await add("other");
		fixture.probe.mockRejectedValueOnce(new Error("Permission denied (publickey)"));
		await expect(manager.connect(await command(first))).rejects.toThrow("Permission denied");
		expect((await manager.connect(await command(second))).state).toBe("connected");
		expect((await manager.getStatus()).failures?.[first]).toMatchObject({
			errorKind: "authentication",
			failedPhase: "checkingVersion",
		});
	});
	it("does not stop a service when package preparation fails", async () => {
		fixture.probe.mockResolvedValue({
			...probe,
			installedReleaseId: "v0.6.10",
			serviceState: "running",
			service: runtimeInfo("v0.6.10"),
		});
		fixture.download.mockImplementationOnce(async (_item, _directory, _signal, _request, onDownloading) => {
			onDownloading?.();
			throw new Error("Runtime download SHA256 mismatch");
		});
		await expect(connect()).rejects.toThrow("SHA256");
		expect((await manager.getStatus()).failedPhase).toBe("downloading");
		expect(fixture.maintain).not.toHaveBeenCalled();
	});
	it("rejects existing data with missing identity but accepts a genuinely empty first install", async () => {
		fixture.probe.mockResolvedValue({ ...probe, environmentId: undefined, agentDataExists: true });
		await expect(connect()).rejects.toThrow("identity missing");
		expect(fixture.download).not.toHaveBeenCalled();
		fixture.probe.mockResolvedValue({
			...probe,
			installed: false,
			installedReleaseId: undefined,
			environmentId: undefined,
			agentDataExists: false,
		});
		fixture.install.mockImplementationOnce(async () => {
			fixture.probe.mockResolvedValue({ ...probe, environmentId: undefined, agentDataExists: false });
		});
		expect((await connect()).state).toBe("connected");
	});
	it("retains the failed phase and resumes from an installation that actually completed", async () => {
		fixture.probe.mockResolvedValue({ ...probe, installedReleaseId: "v0.6.10" });
		fixture.install.mockImplementationOnce(async (_probe, _archive, _metadata, _signal, onPhase) => {
			onPhase("installing");
			fixture.probe.mockResolvedValue(probe);
			throw new Error("Remote installation result is unconfirmed");
		});
		await expect(connect()).rejects.toThrow("unconfirmed");
		expect((await manager.getStatus()).failedPhase).toBe("installing");
		expect((await connect()).state).toBe("connected");
		expect(fixture.install).toHaveBeenCalledTimes(1);
		expect((await manager.getStatus()).failures).toEqual({});
	});
	it("rejects a non-target final handshake before binding an execution route", async () => {
		fixture.connect.mockResolvedValueOnce({ info: runtimeInfo("v0.6.10"), disconnect: fixture.close });
		await expect(connect()).rejects.toThrow("expected the desktop runtime");
		expect(fixture.attach).not.toHaveBeenCalled();
		expect((await manager.getCatalog()).lastSuccessfulConnectionId).toBeNull();
	});
	it("installs a missing runtime and connects without an installation confirmation", async () => {
		fixture.probe.mockResolvedValue({ ...probe, installed: false, installedReleaseId: undefined });
		const ready = await connect();
		expect(ready.state).toBe("connected");
		expect(ready.installation).toBeUndefined();
		expect(fixture.install).toHaveBeenCalled();
		expect((await manager.getCatalog()).lastSuccessfulConnectionId).toBe(ready.connectionId);
	});
});

describe("startup connection preference", () => {
	it("skips a disabled last-successful target without trying another bound bookmark", async () => {
		const binding = {
			environmentId: "data",
			uid: probe.uid,
			canonicalAgentDir: probe.agentDir,
			node: probe.node,
			target: probe.target,
		};
		await writeFile(
			`${fixture.directory}/remote-connection.json`,
			JSON.stringify({
				version: 2,
				lastSuccessfulConnectionId: "primary",
				records: [
					{ connectionId: "primary", alias: "dev", revision: 0, binding },
					{ connectionId: "backup", alias: "backup", revision: 0, binding },
				],
			}),
		);
		const before = await manager.getCatalog();
		const saved = await manager.setStartupAutoConnect({
			epoch: before.epoch,
			connectionId: "primary",
			recordRevision: 0,
			startupAutoConnect: false,
		});
		expect(saved.records[1]).toEqual(before.records[1]);
		await manager.shutdown();
		manager = new RemoteConnectionManager();
		const authorize = vi.fn(async () => {});
		await manager.startAutoConnect(authorize);
		expect(await manager.getCatalog()).toMatchObject({
			lastSuccessfulConnectionId: "primary",
			records: [{ connectionId: "primary", startupAutoConnect: false, binding }, before.records[1]],
		});
		expect(await manager.getStatus()).toMatchObject({ state: "disconnected", connectionId: "primary" });
		expect(authorize).not.toHaveBeenCalled();
		expect(fixture.probe).not.toHaveBeenCalled();
	});
	it("keeps a manual connection and its in-process reconnects when startup is disabled", async () => {
		const id = await add();
		const initial = await manager.getCatalog();
		const pending = deferred<SshPreflight>();
		fixture.probe.mockReturnValueOnce(pending.promise);
		const connecting = manager.connect(await command(id));
		await vi.waitFor(() => expect(fixture.probe).toHaveBeenCalled());
		try {
			await manager.setStartupAutoConnect({
				epoch: initial.epoch,
				connectionId: id,
				recordRevision: 0,
				startupAutoConnect: false,
			});
		} finally {
			pending.resolve(probe);
			await connecting;
		}
		expect(await manager.getStatus()).toMatchObject({ state: "connected" });
		const [record] = (await manager.getCatalog()).records;
		expect(record).toMatchObject({ startupAutoConnect: false, binding: { environmentId: "data" } });
		vi.useFakeTimers();
		const active = fixture.connect.mock.lastCall;
		assert(active);
		active[1].onClose();
		expect(await manager.getStatus()).toMatchObject({ state: "reconnecting" });
		await vi.runAllTimersAsync();
		await vi.waitFor(async () => expect(await manager.getStatus()).toMatchObject({ state: "connected" }));
		expect((await manager.getCatalog()).records[0]).toEqual(record);
	});
	it("saves changes without touching an active link, and uses the new setting on next startup", async () => {
		await connect();
		const status = await manager.getStatus();
		const initial = await manager.getCatalog();
		const [record] = initial.records;
		assert(record);
		const edit = { epoch: initial.epoch, connectionId: record.connectionId, recordRevision: record.revision };
		const disabledCatalog = await manager.setStartupAutoConnect({ ...edit, startupAutoConnect: false });
		const [disabled] = disabledCatalog.records;
		assert(disabled);
		const enabled = await manager.setStartupAutoConnect({
			...edit,
			recordRevision: disabled.revision,
			startupAutoConnect: true,
		});
		expect(enabled.records[0]).toMatchObject({ startupAutoConnect: true, binding: record.binding });
		const afterPreference = await manager.getStatus();
		expect(afterPreference.revision).toBeGreaterThan(status.revision);
		expect(afterPreference.connections).toEqual(status.connections);
		expect(fixture.connect).toHaveBeenCalledTimes(1);
		expect(fixture.close).not.toHaveBeenCalled();
		expect(fixture.stop).not.toHaveBeenCalled();
		await manager.shutdown();
		manager = new RemoteConnectionManager();
		await manager.startAutoConnect(async () => {});
		expect(await manager.getStatus()).toMatchObject({
			state: "connected",
			connectionId: record.connectionId,
		});
	});
	it("rejects a stale edit or a failed save and retains the confirmed preference", async () => {
		await connect();
		const initial = await manager.getCatalog();
		const [record] = initial.records;
		assert(record);
		const edit = { epoch: initial.epoch, connectionId: record.connectionId, recordRevision: record.revision };
		const confirmed = await manager.setStartupAutoConnect({ ...edit, startupAutoConnect: false });
		const [saved] = confirmed.records;
		assert(saved);
		await expect(manager.setStartupAutoConnect({ ...edit, startupAutoConnect: true })).rejects.toThrow(
			"Stale",
		);
		fixture.failCatalogRename = true;
		fixture.send.mockClear();
		await expect(
			manager.setStartupAutoConnect({
				...edit,
				recordRevision: saved.revision,
				startupAutoConnect: true,
			}),
		).rejects.toThrow("disk full");
		expect(fixture.send).not.toHaveBeenCalled();
		expect(await manager.getCatalog()).toEqual(confirmed);
		await manager.shutdown();
		manager = new RemoteConnectionManager();
		expect((await manager.getCatalog()).records).toEqual(confirmed.records);
	});
});

describe("installation, retries and explicit stop", () => {
	it("rejects obsolete installation confirmations without mutating the server", async () => {
		const id = await add();
		await expect(manager.installAndConnect({ ...(await command(id)), token: "obsolete" })).rejects.toThrow(
			"expired",
		);
		expect(fixture.install).not.toHaveBeenCalled();
	});
	it("cancels preparation without installing and ignores its late result", async () => {
		fixture.probe.mockResolvedValue({ ...probe, installed: false, installedReleaseId: undefined });
		const gate = deferred<string>();
		fixture.download.mockReturnValueOnce(gate.promise);
		const installing = connect();
		await vi.waitFor(() => expect(fixture.download).toHaveBeenCalled());
		const cancellation = disconnect();
		await vi.waitFor(async () => expect((await manager.getStatus()).phase).toBe("cancelling"));
		gate.resolve("/isolated/archive");
		await Promise.all([installing, cancellation]);
		expect((await manager.getStatus()).state).toBe("disconnected");
		expect(fixture.install).not.toHaveBeenCalled();
	});
	it("keeps the slot occupied until cancelled installation work has released local resources", async () => {
		fixture.probe.mockResolvedValue({ ...probe, installed: false, installedReleaseId: undefined });
		const gate = deferred<void>();
		fixture.install.mockReturnValueOnce(gate.promise);
		const installation = connect();
		await vi.waitFor(() => expect(fixture.install).toHaveBeenCalled());
		const cancellation = disconnect();
		try {
			await vi.waitFor(async () => expect(await manager.getStatus()).toMatchObject({ phase: "cancelling" }));
			await expect(manager.connect(await command())).rejects.toThrow();
		} finally {
			gate.resolve();
			await Promise.all([installation, cancellation]);
		}
		expect(await manager.getStatus()).toMatchObject({ state: "disconnected", cancelledUncertain: true });
		expect(fixture.connect).not.toHaveBeenCalled();
	});
	it("checks the bundled target even when the runtime is already installed", async () => {
		await connect();
		expect(fixture.manifest).toHaveBeenCalled();
		expect(fixture.install).not.toHaveBeenCalled();
		expect(fixture.maintain).not.toHaveBeenCalled();
	});
	it("restores only the last successful host and automatically installs in background", async () => {
		await connect();
		expect((await manager.getCatalog()).records[0]).not.toHaveProperty("startupAutoConnect");
		await add("backup");
		await manager.shutdown();
		fixture.connect.mockClear();
		fixture.probe.mockResolvedValue({ ...probe, installed: false, installedReleaseId: undefined });
		manager = new RemoteConnectionManager();
		manager.startAutoConnect(async () => {});
		await vi.waitFor(async () => expect((await manager.getStatus()).state).toBe("connected"));
		expect(fixture.probe).toHaveBeenLastCalledWith("dev", expect.anything(), probe.node);
		expect(fixture.download).toHaveBeenCalled();
		expect(fixture.install).toHaveBeenCalled();
		expect((await manager.getStatus()).installation).toBeUndefined();
	});
	it("reports cancellation of an in-flight read-only check", async () => {
		const id = await add(),
			pending = deferred<SshPreflight>();
		fixture.probe.mockImplementationOnce(() => pending.promise);
		const checking = manager.preflight(await command(id));
		const rejection = expect(checking).rejects.toThrow("cancelled");
		await vi.waitFor(() => expect(fixture.probe).toHaveBeenCalled());
		const cancellation = disconnect();
		await vi.waitFor(async () => expect(await manager.getStatus()).toMatchObject({ phase: "cancelling" }));
		pending.resolve(probe);
		await cancellation;
		await rejection;
		expect((await manager.getStatus()).state).toBe("disconnected");
	});
	it("bounds network retries, but stops attempting after cancellation", async () => {
		const id = await add();
		vi.useFakeTimers();
		fixture.probe.mockRejectedValue(new Error("SSH connection closed"));
		await expect(manager.connect(await command(id))).rejects.toThrow();
		expect((await manager.getStatus()).state).toBe("reconnecting");
		await vi.runAllTimersAsync();
		expect(fixture.probe).toHaveBeenCalledTimes(6);
		await expect(manager.connect(await command())).rejects.toThrow();
		await disconnect();
		await vi.runAllTimersAsync();
		expect(fixture.probe).toHaveBeenCalledTimes(7);
	});
	it("does not claim a stop until remote ownership release is confirmed", async () => {
		await connect();
		const pending = deferred<void>();
		fixture.stop.mockImplementationOnce(() => pending.promise);
		const old = await command(),
			stopping = manager.stopService(old);
		await vi.waitFor(async () => expect((await manager.getStatus()).state).toBe("stopping"));
		await expect(manager.disconnect(old)).rejects.toThrow("stop");
		await expect(
			manager.forget({ ...old, recordRevision: (await manager.getCatalog()).records[0]!.revision }),
		).rejects.toThrow("stop");
		pending.resolve();
		expect(await stopping).toMatchObject({ state: "disconnected", serviceStopped: true });
	});
	it.each([true, false])(
		"keeps stopping until local bridge exit after confirmation=%s",
		async (confirmed) => {
			await connect();
			const closed = deferred<void>();
			fixture.close.mockImplementationOnce(() => closed.promise);
			if (!confirmed) fixture.stop.mockRejectedValueOnce(new Error("stop check failed"));
			let settled = false,
				failure: unknown;
			const stopped = manager.stopService(await command()).then(
				() => {
					settled = true;
				},
				(error) => {
					settled = true;
					failure = error;
				},
			);
			try {
				await vi.waitFor(() => expect(fixture.close).toHaveBeenCalled());
				expect(settled).toBe(false);
				expect((await manager.getStatus()).state).toBe("stopping");
			} finally {
				closed.resolve();
				await stopped;
			}
			if (confirmed) expect((await manager.getStatus()).serviceStopped).toBe(true);
			else {
				expect(failure).toBeInstanceOf(Error);
				expect((await manager.getStatus()).stopUnconfirmed).toBe(true);
			}
		},
	);

	it("waits for the in-flight stop probe during application shutdown", async () => {
		await connect();
		const pending = deferred<void>();
		fixture.stop.mockImplementationOnce(() => pending.promise);
		const stopped = manager.stopService(await command());
		await vi.waitFor(() => expect(fixture.stop).toHaveBeenCalled());
		let finished = false;
		const shutdown = manager.shutdown().then(() => {
			finished = true;
		});
		try {
			await vi.waitFor(() => expect(fixture.close).toHaveBeenCalled());
			expect(finished).toBe(false);
		} finally {
			pending.resolve();
			await stopped;
			await shutdown;
		}
	});

	it("does not infer owner release from a missing socket, and only clears uncertainty after proof", async () => {
		await connect();
		fixture.manifest.mockResolvedValue({ ...manifest, releaseId: "v2.0.0", runtimeVersion: "2.0.0" });
		fixture.install.mockImplementation(async () => {
			fixture.probe.mockResolvedValue({ ...probe, installedReleaseId: "v2.0.0", ownerReleased: true });
		});
		fixture.stop.mockRejectedValueOnce(new Error("owner may still be running"));
		await expect(manager.stopService(await command())).rejects.toThrow();
		fixture.probe.mockResolvedValue({ ...probe, serviceState: "stopped", ownerReleased: false });
		await manager.preflight(await command());
		expect((await manager.getStatus()).stopUnconfirmed).toBe(true);
		await expect(manager.prepareInstall(await command())).rejects.toThrow("unconfirmed");
		expect(fixture.install).not.toHaveBeenCalled();
		fixture.probe.mockResolvedValue({ ...probe, serviceState: "stopped", ownerReleased: true });
		await manager.preflight(await command());
		expect((await manager.getStatus()).stopUnconfirmed).toBe(false);
		expect((await manager.prepareInstall(await command())).state).toBe("connected");
		expect((await manager.getCatalog()).records[0]?.binding?.releaseId).toBe("v2.0.0");
	});

	it("keeps an active record until its local bridge has exited during removal", async () => {
		await connect();
		const record = (await manager.getCatalog()).records[0];
		assert(record);
		const closed = deferred<void>();
		fixture.close.mockImplementationOnce(() => closed.promise);
		let complete = false;
		const removing = manager.forget({ ...(await command()), recordRevision: record.revision }).then(() => {
			complete = true;
		});
		try {
			await vi.waitFor(async () => expect(await manager.getStatus()).toMatchObject({ phase: "cancelling" }));
			expect(complete).toBe(false);
			expect((await manager.getCatalog()).records).toHaveLength(1);
		} finally {
			closed.resolve();
			await removing;
		}
		expect((await manager.getCatalog()).records).toHaveLength(0);
		expect((await manager.getStatus()).state).toBe("disconnected");
	});

	it("allows an admitted removal to commit after shutdown starts", async () => {
		await connect();
		const record = (await manager.getCatalog()).records[0];
		assert(record);
		const closed = deferred<void>();
		fixture.close.mockImplementationOnce(() => closed.promise);
		const removing = manager.forget({ ...(await command()), recordRevision: record.revision });
		let shutdown: Promise<void> | undefined;
		try {
			await vi.waitFor(() => expect(fixture.close).toHaveBeenCalledOnce());
			shutdown = manager.shutdown();
		} finally {
			closed.resolve();
			await Promise.all([removing, shutdown]);
		}
		expect((await manager.getCatalog()).records).toEqual([]);
	});

	it("a failed stop remains explicitly unconfirmed", async () => {
		await connect();
		fixture.stop.mockRejectedValueOnce(new Error("owner may still be running"));
		await expect(manager.stopService(await command())).rejects.toThrow();
		expect(await manager.getStatus()).toMatchObject({ state: "error", stopUnconfirmed: true });
	});
	it("catalog writes remain real JSON and contain no credentials", async () => {
		await connect();
		const disk = JSON.parse(await readFile(`${fixture.directory}/remote-connection.json`, "utf8"));
		expect(disk.version).toBe(2);
		expect(disk.records[0].binding.target).toEqual(probe.target);
		expect(disk).not.toHaveProperty("installation");
	});
});

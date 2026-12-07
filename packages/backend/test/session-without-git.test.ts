import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isGitUnavailableError } from "../src/git";
import { PiBackend } from "../src/pi-backend";
import { clearChannelWatchEnabledCache } from "../src/tools/channel-watch/config";
import { ChannelBackendHost } from "../src/tools/channels/backend-host";
import * as channelProject from "../src/tools/channels/project";

const exec = promisify(execFile);

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	try {
		for (const close of cleanup.splice(0).reverse()) await close();
	} finally {
		clearChannelWatchEnabledCache();
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
	}
});

function clearPathEnv(): () => void {
	const saved: Array<[string, string | undefined]> = [];
	for (const key of Object.keys(process.env)) {
		if (key.toUpperCase() === "PATH") {
			saved.push([key, process.env[key]]);
			process.env[key] = "";
		}
	}
	if (!saved.some(([key]) => key === "PATH")) saved.push(["PATH", undefined]);
	process.env.PATH = "";
	return () => {
		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	};
}

async function createFixture() {
	const base = fileURLToPath(new URL("../../../.local/tmp/session-without-git", import.meta.url));
	await mkdir(base, { recursive: true });
	const root = await mkdtemp(join(base, "case-"));
	cleanup.push(() => rm(root, { recursive: true, force: true }));
	const agentDir = join(root, "agent");
	const plainDir = join(root, "plain");
	const repoDir = join(root, "repo");
	const repoChildDir = join(repoDir, "nested");
	await Promise.all([agentDir, plainDir, repoChildDir].map((dir) => mkdir(dir, { recursive: true })));
	await exec("git", ["init", "--quiet", repoDir]);
	for (const key of ["HOME", "USERPROFILE", "TMPDIR", "XDG_CONFIG_HOME", "XDG_CACHE_HOME"]) {
		vi.stubEnv(key, root);
	}
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	vi.stubEnv("GIT_CEILING_DIRECTORIES", root);
	const makeBackend = () => {
		const backend = new PiBackend({ projectTrust: false, permissionGates: false });
		cleanup.push(() => backend.shutdown());
		return backend;
	};
	const makeHost = () => {
		const host = new ChannelBackendHost(agentDir, () => {
			throw new Error("unexpected channel service");
		});
		cleanup.push(() => host.close());
		return host;
	};
	return { root, agentDir, plainDir, repoDir, repoChildDir, makeBackend, makeHost };
}

function createHistoricalSession(cwd: string, sessionDir?: string) {
	const manager = SessionManager.create(cwd, sessionDir);
	manager.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
	const file = manager.getSessionFile();
	if (!file) throw new Error("Missing fixture session file");
	return { id: manager.getSessionId(), file };
}

describe("sessions without Git or macOS Command Line Tools", () => {
	it("creates, opens, and queries channel subscriptions when Git is absent from PATH without writing false bindings", async () => {
		const f = await createFixture();
		const canonicalRepo = await realpath(f.repoDir);
		const unbound = createHistoricalSession(f.repoChildDir, join(f.agentDir, "sessions-unbound"));

		// Create a genuinely bound historical session while Git is still available.
		const setup = f.makeBackend();
		const boundCreated = await setup.createSession({ cwd: f.repoDir });
		// SAFETY: Read-only test inspection of internal registry to flush initial session entry to disk.
		const setupRegistry = (
			setup as unknown as {
				registry: { get(id: string): { session: { sessionManager: SessionManager } } | undefined };
			}
		).registry;
		const boundManager = setupRegistry.get(boundCreated.sessionId)?.session.sessionManager;
		if (!boundManager) throw new Error("Missing setup session manager");
		boundManager.appendMessage({ role: "user", content: "bound history", timestamp: Date.now() });
		const boundFile = boundManager.getSessionFile();
		if (!boundFile) throw new Error("Missing bound session file");
		await setup.shutdown();

		const restorePath = clearPathEnv();
		cleanup.push(restorePath);

		// resolveChannelProject itself must retain its strict error contract.
		await expect(channelProject.resolveChannelProject(f.plainDir)).rejects.toMatchObject({
			code: "ENOENT",
		});

		const backend = f.makeBackend();
		const plainSession = await backend.createSession({ cwd: f.plainDir });
		const nestedSession = await backend.createSession({ cwd: f.repoChildDir });
		const dailyDir = await backend.getDailyDir();
		if (!dailyDir) throw new Error("Missing daily directory");
		const dailySession = await backend.createSession({ cwd: dailyDir });

		await writeFile(join(f.agentDir, "settings.json"), JSON.stringify({ channelWatchEnabled: false }));
		clearChannelWatchEnabledCache();
		const watchDisabledSession = await backend.createSession({ cwd: f.plainDir });
		await writeFile(join(f.agentDir, "settings.json"), JSON.stringify({ channelWatchEnabled: true }));
		clearChannelWatchEnabledCache();

		await expect(backend.getChannelSubscriptions(plainSession.sessionId)).resolves.toMatchObject({
			sessionId: plainSession.sessionId,
			topics: [],
			live: true,
		});
		await expect(backend.getChannelSubscriptions(nestedSession.sessionId)).resolves.toMatchObject({
			sessionId: nestedSession.sessionId,
			topics: [],
			live: true,
		});

		const openedUnbound = await backend.openSession(unbound.file);
		expect(openedUnbound.sessionId).toBe(unbound.id);
		await expect(backend.getChannelSubscriptions(unbound.id)).resolves.toMatchObject({
			sessionId: unbound.id,
			topics: [],
			live: true,
		});

		const openedBound = await backend.openSession(boundFile);
		expect(openedBound.sessionId).toBe(boundCreated.sessionId);
		await expect(backend.getChannelSubscriptions(boundCreated.sessionId)).resolves.toMatchObject({
			sessionId: boundCreated.sessionId,
			topics: [],
			live: true,
		});

		const host = f.makeHost();
		expect(await host.binding(plainSession.sessionId)).toBeUndefined();
		expect(await host.binding(nestedSession.sessionId)).toBeUndefined();
		expect(await host.binding(dailySession.sessionId)).toBeUndefined();
		expect(await host.binding(watchDisabledSession.sessionId)).toBeUndefined();
		expect(await host.binding(unbound.id)).toBeUndefined();
		expect((await host.binding(boundCreated.sessionId))?.root).toBe(canonicalRepo);
	}, 30_000);

	it("still rejects explicit channelProjectRoot without Git and preserves containment and dubious-ownership errors", async () => {
		const f = await createFixture();
		const outsideDir = join(f.root, "outside");
		await mkdir(outsideDir, { recursive: true });
		const unbound = createHistoricalSession(f.plainDir, join(f.agentDir, "sessions-unbound"));

		const restorePath = clearPathEnv();
		const backend = f.makeBackend();
		try {
			await expect(
				backend.createSession({ cwd: f.repoChildDir, channelProjectRoot: f.repoDir }),
			).rejects.toMatchObject({ code: "ENOENT" });
			await expect(backend.createSession({ cwd: outsideDir, channelProjectRoot: f.repoDir })).rejects.toThrow(
				"Channel project root does not contain cwd",
			);
		} finally {
			restorePath();
		}

		const openOk = await backend.createSession({ cwd: f.plainDir });
		const dubious = Object.assign(new Error("Command failed: git rev-parse --show-toplevel"), {
			code: 128,
			stderr: "fatal: detected dubious ownership in repository at '/untrusted'\n",
		});
		const spy = vi.spyOn(channelProject, "resolveChannelProject").mockRejectedValue(dubious);
		await expect(backend.createSession({ cwd: f.plainDir })).rejects.toBe(dubious);
		await expect(backend.openSession(unbound.file)).rejects.toBe(dubious);
		await expect(backend.getChannelSubscriptions(openOk.sessionId)).rejects.toBe(dubious);

		const containmentErr = new Error("Channel project root does not contain cwd");
		spy.mockRejectedValue(containmentErr);
		await expect(backend.getChannelSubscriptions(openOk.sessionId)).rejects.toBe(containmentErr);
	}, 30_000);

	it("handles macOS Xcode Command Line Tools shim failures and EACCES spawn errors across create, open, and subscriptions", async () => {
		const f = await createFixture();
		const unboundXcrun = createHistoricalSession(f.plainDir, join(f.agentDir, "sessions-xcrun"));
		const unboundEacces = createHistoricalSession(f.plainDir, join(f.agentDir, "sessions-eacces"));

		const xcrunError = Object.assign(
			new Error(
				"Command failed: git rev-parse --show-toplevel\nxcrun: error: invalid active developer path (/Library/Developer/CommandLineTools), missing xcrun at: /Library/Developer/CommandLineTools/usr/bin/xcrun\n",
			),
			{
				code: 1,
				stderr:
					"xcrun: error: invalid active developer path (/Library/Developer/CommandLineTools), missing xcrun at: /Library/Developer/CommandLineTools/usr/bin/xcrun\n",
			},
		);
		const spy = vi.spyOn(channelProject, "resolveChannelProject").mockRejectedValue(xcrunError);
		const backend = f.makeBackend();

		const created = await backend.createSession({ cwd: f.plainDir });
		await expect(backend.createSession({ cwd: f.repoChildDir, channelProjectRoot: f.repoDir })).rejects.toBe(
			xcrunError,
		);

		const opened = await backend.openSession(unboundXcrun.file);
		expect(opened.sessionId).toBe(unboundXcrun.id);
		await expect(backend.getChannelSubscriptions(created.sessionId)).resolves.toMatchObject({
			sessionId: created.sessionId,
			topics: [],
			live: true,
		});
		await expect(backend.getChannelSubscriptions(opened.sessionId)).resolves.toMatchObject({
			sessionId: opened.sessionId,
			topics: [],
			live: true,
		});

		const eaccesError = Object.assign(new Error("spawn git EACCES"), {
			code: "EACCES",
			syscall: "spawn git",
		});
		spy.mockRejectedValue(eaccesError);
		const openedPerm = await backend.openSession(unboundEacces.file);
		expect(openedPerm.sessionId).toBe(unboundEacces.id);
		await expect(backend.getChannelSubscriptions(openedPerm.sessionId)).resolves.toMatchObject({
			sessionId: openedPerm.sessionId,
			topics: [],
			live: true,
		});

		const host = f.makeHost();
		expect(await host.binding(created.sessionId)).toBeUndefined();
		expect(await host.binding(opened.sessionId)).toBeUndefined();
		expect(await host.binding(openedPerm.sessionId)).toBeUndefined();
	}, 30_000);

	it("returns an empty subscription snapshot instead of realpath ENOENT when a historical session cwd has vanished", async () => {
		const f = await createFixture();
		const vanishedDir = join(f.root, "vanished-cwd");
		await mkdir(vanishedDir, { recursive: true });
		const canonicalVanished = await realpath(vanishedDir);
		const historical = createHistoricalSession(canonicalVanished, join(f.agentDir, "sessions-vanished"));

		await rm(vanishedDir, { recursive: true, force: true });
		const realpathErr = await realpath(vanishedDir).catch((error: unknown) => error);
		expect((realpathErr as NodeJS.ErrnoException).code).toBe("ENOENT");
		expect(isGitUnavailableError(realpathErr)).toBe(false);

		const backend = f.makeBackend();
		const meta = await backend.openSession(historical.file);
		expect(meta.sessionId).toBe(historical.id);
		await expect(backend.getChannelSubscriptions(meta.sessionId)).resolves.toMatchObject({
			sessionId: meta.sessionId,
			topics: [],
			live: true,
		});
	}, 30_000);
});

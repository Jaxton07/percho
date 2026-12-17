import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { AgentSession, getAgentDir, SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { JsonStore } from "../src/json-store";
import { PiBackend } from "../src/pi-backend";
import { runtimePaths } from "../src/runtime/paths";
import { SessionCatalog } from "../src/session/catalog";
import { initializeLocalStorage, inspectLocalStorage } from "../src/storage/local-storage";
import { selectLocalStorage, validateStorageSelection } from "../src/storage/path-policy";

const base = resolve("../../.local/tmp/session-archive-catalog/integration");
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.restoreAllMocks();
});
async function fixture(remote = false) {
	await mkdir(base, { recursive: true });
	const root = await mkdtemp(join(base, "backend-"));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = join(root, "agent");
	cleanups.push(async () => {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		await rm(root, { recursive: true, force: true });
	});
	const cwd = join(root, "project");
	await mkdir(cwd);
	const agentDir = join(root, "agent");
	expect(getAgentDir()).toBe(agentDir);
	const backend = new PiBackend({
		projectTrust: false,
		permissionGates: false,
		...(remote ? { disabledDailyAgentDir: agentDir } : {}),
	});
	cleanups.push(() => backend.dispose());
	return { backend, cwd, root, agentDir };
}
it("verifies an explicitly addressed child for readonly navigation without indexing it", async () => {
	const { backend, cwd, root, agentDir } = await fixture(true);
	const child = join(agentDir, "sessions-subagents", "project", "child.jsonl");
	const outside = join(root, "outside.jsonl");
	const alias = join(dirname(child), "alias.jsonl");
	const header = (id: string) =>
		`${JSON.stringify({ type: "session", version: 3, id, cwd, timestamp: "2026-01-01T00:00:00Z" })}\n`;
	await mkdir(dirname(child), { recursive: true });
	await mkdir(join(agentDir, "sessions"), { recursive: true });
	await writeFile(child, header("child"));
	await writeFile(outside, header("outside"));
	await symlink(outside, alias, "file");
	const link = join(dirname(child), "link");
	await symlink(cwd, link, "junction");
	const viaDotDot = `${link}${sep}..${sep}child.jsonl`;
	await backend.getSessionCatalog().refresh();

	const refs = [
		{ sessionFile: child },
		{ sessionFile: child, sessionId: "wrong" },
		{ sessionId: "child" },
		{ sessionFile: outside },
		{ sessionFile: alias },
		{ sessionFile: join(dirname(child), "missing.jsonl") },
		{ sessionFile: viaDotDot },
	];
	const results = await backend.verifySessionCatalog(refs);
	expect(results.map(({ status }) => status)).toEqual([
		"present",
		"ambiguous",
		"missing",
		"unknown",
		"unknown",
		"unknown",
		"present",
	]);
	expect(results[0]?.meta).toMatchObject({ sessionId: "child", sessionFile: child, cwd, readOnly: true });
	await expect(backend.openSession(viaDotDot)).resolves.toMatchObject({ sessionId: "child", readOnly: true });
	await expect(backend.openSession(alias)).rejects.toThrow("Not a managed subagent session file");
	await expect(backend.getSessionCatalog().verify([{ sessionFile: child }])).resolves.toMatchObject([
		{ status: "unknown" },
	]);
	expect((await backend.querySessionCatalog({ refresh: true })).sessions).toEqual([]);
});

it("opens a child read-only through an alternate directory spelling and reuses the canonical view", async () => {
	const { backend, cwd, agentDir } = await fixture(true);
	const childDir = join(agentDir, "sessions-subagents", "project");
	const child = join(childDir, "child.jsonl");
	const alternateDir = join(cwd, "child-transcripts");
	await mkdir(childDir, { recursive: true });
	await writeFile(
		child,
		`${JSON.stringify({ type: "session", version: 3, id: "child", cwd, timestamp: "2026-01-01T00:00:00Z" })}\n`,
	);
	await symlink(childDir, alternateDir, "junction");

	const viaAlternate = await backend.openSession(join(alternateDir, "child.jsonl"));
	expect(viaAlternate).toMatchObject({ sessionId: "child", sessionFile: child, readOnly: true });
	await expect(backend.openSession(child)).resolves.toEqual(viaAlternate);
	expect(backend.getLoadedSessions()).toHaveLength(1);
});

it("reports a first environment without session storage as a complete empty project list", async () => {
	const base = resolve("../../.local/tmp/ssh-sidebar-implementation");
	await mkdir(base, { recursive: true });
	const root = await mkdtemp(join(base, "first-"));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = join(root, "agent");
	const backend = new PiBackend({ projectTrust: false, permissionGates: false });
	try {
		await backend.querySessionProjects();
		await backend.getSessionCatalog().refresh();
		const result = await backend.querySessionProjects();
		expect(result.projects).toEqual([]);
		expect(result.errors).toBe(0);
		expect(result.complete).toBe(true);
		expect(result.scan).toBeNull();
	} finally {
		await backend.dispose();
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		await rm(root, { recursive: true, force: true });
	}
});

it("discovers an explicitly initialized empty desktop environment", async () => {
	const base = resolve("../../.local/tmp/ssh-sidebar-implementation");
	await mkdir(base, { recursive: true });
	const root = await mkdtemp(join(base, "desktop-"));
	const selection = await validateStorageSelection(selectLocalStorage(root, true, {}));
	await initializeLocalStorage(await inspectLocalStorage(selection), "empty");
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = selection.target;
	const backend = new PiBackend({ projectTrust: false, permissionGates: false });
	try {
		await backend.querySessionProjects();
		await backend.getSessionCatalog().refresh();
		expect(await backend.querySessionProjects()).toMatchObject({ projects: [], errors: 0, complete: true });
	} finally {
		await backend.dispose();
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		await rm(root, { recursive: true, force: true });
	}
});

it("discovers a newly initialized remote runtime after its identity is saved", async () => {
	// Keep the socket under macOS's 104-byte path limit in nested worktrees.
	const base = resolve("../../.local/tmp/ssh");
	await mkdir(base, { recursive: true });
	const root = await mkdtemp(join(base, "r-"));
	const paths = await runtimePaths(root);
	await writeFile(join(paths.agent, "environment.json"), JSON.stringify({ environmentId: "test" }));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = paths.agent;
	const backend = new PiBackend({ projectTrust: false, permissionGates: false });
	try {
		await backend.querySessionProjects();
		await backend.getSessionCatalog().refresh();
		expect(await backend.querySessionProjects()).toMatchObject({ projects: [], errors: 0, complete: true });
	} finally {
		await backend.dispose();
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		await rm(root, { recursive: true, force: true });
	}
});

it("discovers later saved history and preserves its summary when storage disappears across restart", async () => {
	const base = resolve("../../.local/tmp/ssh-sidebar-implementation");
	await mkdir(base, { recursive: true });
	const root = await mkdtemp(join(base, "history-"));
	const agent = join(root, "agent");
	const cwd = join(root, "project");
	await mkdir(cwd);
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agent;
	let backend = new PiBackend({ projectTrust: false, permissionGates: false });
	try {
		await backend.querySessionProjects();
		await backend.getSessionCatalog().refresh();
		expect(await backend.querySessionProjects()).toMatchObject({ projects: [], complete: true });
		const manager = SessionManager.create(cwd);
		manager.appendMessage({ role: "user", content: "History", timestamp: Date.now() });
		await backend.getSessionCatalog().refresh();
		expect((await backend.querySessionProjects()).projects.map((project) => project.cwd)).toEqual([cwd]);
		await rm(join(agent, "sessions"), { recursive: true });
		await backend.getSessionCatalog().refresh();
		const failed = await backend.querySessionProjects();
		expect(failed.projects.map((project) => project.cwd)).toEqual([cwd]);
		expect(failed).toMatchObject({ errors: 1, complete: false });
		await backend.dispose();
		backend = new PiBackend({ projectTrust: false, permissionGates: false });
		await backend.querySessionProjects();
		await backend.getSessionCatalog().refresh();
		const restarted = await backend.querySessionProjects();
		expect(restarted.projects.map((project) => project.cwd)).toEqual([cwd]);
		expect(restarted).toMatchObject({ errors: 1, complete: false });
		await backend.dispose();
		await rm(join(agent, "session-catalog.sqlite"));
		backend = new PiBackend({ projectTrust: false, permissionGates: false });
		await backend.querySessionProjects();
		await backend.getSessionCatalog().refresh();
		// 索引也丢失后已无任何可证明的历史，按从未使用过处理；仍然不能创建会话目录。
		expect(await backend.querySessionProjects()).toMatchObject({ projects: [], errors: 0, complete: true });
		await expect(readFile(join(agent, "sessions"))).rejects.toMatchObject({ code: "ENOENT" });
	} finally {
		await backend.dispose();
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		await rm(root, { recursive: true, force: true });
	}
});

it("reports an existing but never-used environment as empty without initializing its storage", async () => {
	const base = resolve("../../.local/tmp/ssh-sidebar-implementation");
	await mkdir(base, { recursive: true });
	const root = await mkdtemp(join(base, "existing-"));
	const agent = join(root, "agent");
	await mkdir(agent);
	await writeFile(join(agent, "environment.json"), JSON.stringify({ environmentId: "existing" }));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agent;
	const backend = new PiBackend({ projectTrust: false, permissionGates: false });
	try {
		await backend.querySessionProjects();
		await backend.getSessionCatalog().refresh();
		expect(await backend.querySessionProjects()).toMatchObject({ projects: [], errors: 0, complete: true });
		await expect(readFile(join(agent, "sessions"))).rejects.toMatchObject({ code: "ENOENT" });
	} finally {
		await backend.dispose();
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		await rm(root, { recursive: true, force: true });
	}
});

it("公开项目查询区分无法归属和已归属项目的扫描错误", async () => {
	const base = resolve("../../.local/tmp/ssh-sidebar-implementation");
	await mkdir(base, { recursive: true });
	const root = await mkdtemp(join(base, "diagnostics-"));
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	const backend = new PiBackend({ projectTrust: false, permissionGates: false });
	cleanups.push(async () => {
		await backend.dispose();
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		await rm(root, { recursive: true, force: true });
	});
	const dir = join(agentDir, "sessions", "fixture");
	await mkdir(dir, { recursive: true });
	const file = join(dir, "bad.jsonl");
	await writeFile(file, "broken");
	await backend.querySessionProjects();
	await backend.getSessionCatalog().refresh();
	const unknown = await backend.querySessionProjects();
	expect(unknown.environmentDiagnostics?.errors).toBe(1);
	expect(unknown.environmentDiagnostics?.revision).toBe(unknown.diagnostics?.revision);
	await writeFile(
		file,
		`${JSON.stringify({ type: "session", id: "bad", cwd, timestamp: "2024-01-01T00:00:00Z" })}\n${JSON.stringify({ type: "session_info", name: 42 })}`,
	);
	await backend.getSessionCatalog().refresh();
	const scoped = await backend.querySessionProjects();
	expect(scoped.diagnostics?.errors).toBe(1);
	expect(scoped.environmentDiagnostics?.errors).toBe(0);
	expect((await backend.querySessionCatalog({ cwd })).diagnostics?.errors).toBe(1);
});

it("renames a real unpersisted SDK session through the backend without creating history", async () => {
	const { backend, cwd } = await fixture();
	const meta = await backend.createSession({ cwd });
	await backend.setSessionName(meta.sessionId, "Blank draft");
	expect(backend.getLoadedSessions().find((row) => row.meta.sessionId === meta.sessionId)?.meta.name).toBe(
		"Blank draft",
	);
	await expect(readFile(meta.sessionFile!)).rejects.toMatchObject({ code: "ENOENT" });
	const preview = await backend.previewSessionProjectDeletion(cwd);
	expect(preview.sessionCount).toBe(1);
});
it("refuses deleting a pending archive before touching history or its owner", async () => {
	const { backend, cwd, agentDir } = await fixture();
	const manager = SessionManager.create(cwd);
	manager.appendMessage({ role: "user", content: "Preserve pending history", timestamp: Date.now() });
	const file = manager.getSessionFile()!;
	const meta = await backend.openSession(file);
	const bytes = await readFile(file, "utf8");
	await writeFile(
		join(agentDir, "session-archive.json"),
		JSON.stringify({
			version: 1,
			records: [
				{
					id: meta.sessionId,
					file,
					revision: 1,
					archivedAt: Date.now(),
					opId: "pending-operation",
					phase: "prepared",
				},
			],
		}),
	);
	await expect(backend.deleteSession(meta.sessionId, file)).rejects.toThrow(/unresolved/);
	expect(await readFile(file, "utf8")).toBe(bytes);
	expect(backend.getLoadedSessions().some((row) => row.meta.sessionId === meta.sessionId)).toBe(true);
});

it("keeps authority usable but refuses stale catalog queries when initial bulk mirroring fails", async () => {
	const { backend, cwd, root, agentDir } = await fixture();
	const worker = join(root, "failed-index.mjs");
	const requests = join(root, "requests.log");
	await writeFile(
		worker,
		`import { parentPort, workerData } from "node:worker_threads";
import { appendFileSync } from "node:fs";
parentPort.on("message", ({id, method}) => {
 appendFileSync(workerData.indexPath, method + "\\n");
 parentPort.postMessage(method === "archiveSnapshot" ? {id, error:"index projection unavailable"} : {id, result:undefined});
});`,
	);
	const catalog = new SessionCatalog({
		sessionsDir: join(agentDir, "sessions"),
		indexPath: requests,
		workerPath: worker,
	});
	vi.spyOn(backend, "getSessionCatalog").mockReturnValue(catalog);
	cleanups.push(async () => {
		await backend.dispose();
		await catalog.dispose();
	});
	const manager = SessionManager.create(cwd);
	manager.appendMessage({ role: "user", content: "Readable authority", timestamp: Date.now() });
	await expect(backend.openSession(manager.getSessionFile()!)).resolves.toMatchObject({
		sessionId: manager.getSessionId(),
	});
	await expect(backend.querySessionProjects()).rejects.toThrow(/index projection unavailable/);
	expect((await readFile(requests, "utf8")).split("\n")).not.toContain("projects");
});

it("refuses deleting a loaded session whose source header identity changed", async () => {
	const { backend, cwd } = await fixture();
	const manager = SessionManager.create(cwd);
	manager.appendMessage({ role: "user", content: "Keep the replacement body", timestamp: Date.now() });
	const file = manager.getSessionFile();
	if (!file) throw new Error("Missing session file");
	const meta = await backend.openSession(file);
	const original = await readFile(file, "utf8");
	const newline = original.indexOf("\n");
	const header = JSON.parse(original.slice(0, newline));
	header.id = "externally-replaced-session-id";
	const replacement = Buffer.from(`${JSON.stringify(header)}${original.slice(newline)}`);
	await writeFile(file, replacement);
	const dispose = vi.spyOn(AgentSession.prototype, "dispose");
	await expect(backend.deleteSession(meta.sessionId, file)).rejects.toThrow(/identity changed/);
	expect(dispose).not.toHaveBeenCalled();
	expect(backend.getLoadedSessions().some((row) => row.meta.sessionId === meta.sessionId)).toBe(true);
	expect(await readFile(file)).toEqual(replacement);
});

it("prevents GC from closing a loaded session while its prepared archive write returns", async () => {
	const { backend, cwd, agentDir } = await fixture();
	const manager = SessionManager.create(cwd);
	manager.appendMessage({ role: "user", content: "Archive this conversation", timestamp: Date.now() });
	const file = manager.getSessionFile();
	if (!file) throw new Error("Missing session file");
	const meta = await backend.openSession(file);
	let release!: () => void;
	let reached!: () => void;
	const barrier = new Promise<void>((resolve) => {
		reached = resolve;
	});
	const hold = new Promise<void>((resolve) => {
		release = resolve;
	});
	const write = JsonStore.prototype.write;
	const spy = vi.spyOn(JsonStore.prototype, "write").mockImplementation(async function (value) {
		await write.call(this, value);
		const data = value as { records?: Array<{ id: string; phase: string }> } | null;
		if (data?.records?.some((record) => record.id === meta.sessionId && record.phase === "prepared")) {
			reached();
			await hold;
		}
	});
	const archiving = backend.archiveSession({
		sessionId: meta.sessionId,
		sessionFile: file,
		expectedRevision: 0,
	});
	try {
		await Promise.race([
			barrier,
			archiving.then(() => {
				throw new Error("Archive completed before prepared barrier");
			}),
		]);
		expect(
			JSON.parse(await readFile(join(agentDir, "session-archive.json"), "utf8")).records[0],
		).toMatchObject({
			id: meta.sessionId,
			phase: "prepared",
		});
		await expect(backend.closeSession(meta.sessionId, "gc")).resolves.toEqual({ closed: false });
		expect(backend.getLoadedSessions().some((row) => row.meta.sessionId === meta.sessionId)).toBe(true);
		release();
		await expect(archiving).resolves.toMatchObject({ archived: true });
		expect(
			JSON.parse(await readFile(join(agentDir, "session-archive.json"), "utf8")).records[0],
		).toMatchObject({
			id: meta.sessionId,
			phase: "archived",
		});
	} finally {
		release();
		await Promise.allSettled([archiving]);
		spy.mockRestore();
	}
});

it("refuses deleting a loaded identity with a second source before disposing its owner", async () => {
	const { backend, cwd } = await fixture();
	const manager = SessionManager.create(cwd);
	manager.appendMessage({ role: "user", content: "Keep this conversation", timestamp: Date.now() });
	const file = manager.getSessionFile()!;
	const meta = await backend.openSession(file);
	const duplicate = join(dirname(file), "duplicate.jsonl");
	await copyFile(file, duplicate);
	const bytes = await readFile(file, "utf8");
	await expect(backend.deleteSession(meta.sessionId, file)).rejects.toThrow(/ambiguous/);
	expect(backend.getLoadedSessions().some((row) => row.meta.sessionId === meta.sessionId)).toBe(true);
	expect(await readFile(file, "utf8")).toBe(bytes);
	expect(await readFile(duplicate, "utf8")).toBe(bytes);
});

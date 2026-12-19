import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import type { LanObserverBackend } from "@percho/backend";
import { environmentEntityKey, type LanNavigationPage, type LanNavigationProjects } from "@percho/shared";
import { expect, it, vi } from "vitest";
import { LanConfigService } from "../../../backend/src/lan/config";
import { LanNavigationDirectory } from "../../../backend/src/lan/navigation";
import { LanObserverServer } from "../../../backend/src/lan/server";
import { SessionCatalog } from "../../../backend/src/session/catalog";
import { createLocalLanNavigation } from "./lan-navigation";

const fixture = vi.hoisted(() => ({ root: "", daily: "" }));
vi.mock("electron", () => ({ app: { getPath: () => fixture.root } }));
vi.mock("./daily", () => ({ getDailyDir: () => fixture.daily }));
vi.mock("@percho/backend", async () => ({
	JsonStore: (await import("../../../backend/src/json-store")).JsonStore,
	isLocalNavigationSession: (await import("../../../backend/src/lan/navigation")).isLocalNavigationSession,
}));

it("serves the local desktop navigation through HTTP with real catalog pages, failures and recovery", async ({
	onTestFinished,
}) => {
	const base = resolve(import.meta.dirname, "../../../../.local/tmp/lan-navigation");
	await mkdir(base, { recursive: true });
	const sandbox = await mkdtemp(join(base, "instance-"));
	onTestFinished(() => rm(sandbox, { recursive: true, force: true }));
	const agent = join(sandbox, "agent");
	fixture.root = join(sandbox, "userdata");
	fixture.daily = join(agent, "daily");
	const sessions = join(agent, "sessions");
	const a = join(agent, "a", "same");
	const b = join(agent, "b", "same");
	const empty = join(agent, "empty-project");
	const hidden = join(agent, "hidden-project");
	const remote = environmentEntityKey(
		{ kind: "ssh", connectionId: "test-ssh", environmentId: "remote" },
		"/remote-only",
	);
	await Promise.all(
		[fixture.root, fixture.daily, sessions, a, b, empty, hidden].map((path) =>
			mkdir(path, { recursive: true }),
		),
	);
	const file = (id: string) => join(sessions, `${id}.jsonl`);
	const save = (id: string, cwd: string, day: number) =>
		writeFile(
			file(id),
			[
				{ type: "session", id, cwd, timestamp: `2024-01-${String(day).padStart(2, "0")}T00:00:00Z` },
				{ type: "session_info", name: id },
			]
				.map((row) => JSON.stringify(row))
				.join("\n"),
		);
	await Promise.all([
		...Array.from({ length: 23 }, (_, i) => save(`a-${i + 1}`, a, i + 1)),
		save("b-1", b, 2),
		save("daily-1", fixture.daily, 2),
		save("hidden-1", hidden, 2),
	]);
	const preferences = {
		version: 1,
		projects: [empty, remote],
		projectOrder: [a, empty, hidden, b, remote],
		hiddenProjects: [hidden],
		pinnedProjects: [remote, b],
		pinnedSessions: ["a-1"],
		// Simulated mixed workbench metadata must not be a LAN catalog source.
		catalog: [{ sessionId: "remote-session", cwd: remote }],
		workspace: { unrelated: true },
	};
	const prefsPath = join(fixture.root, "environment-ui-state.json");
	await writeFile(prefsPath, JSON.stringify(preferences));
	const catalog = new SessionCatalog({ sessionsDir: sessions, indexPath: join(fixture.root, "catalog.db") });
	const off = () => () => {};
	const backend: LanObserverBackend = {
		querySessionCatalog: (query) => catalog.query(query),
		verifySessionCatalog: (refs) => catalog.verify(refs),
		getLoadedSessions: () => [],
		getSessionMessages: async () => [],
		getTodos: async () => [],
		getStats: async () => ({ inputTokens: 0, outputTokens: 0, cost: 0 }),
		peekSessionMessages: async () => [],
		listActiveSessionRuntime: () => [{ sessionId: "a-23", streaming: true, compacting: false }],
		getPendingPermissionRequests: () =>
			[{ sessionId: "a-1" }] as ReturnType<LanObserverBackend["getPendingPermissionRequests"]>,
		checkSessionWritable: () => "not_found",
		prompt: async () => {},
		abort: async () => {},
		respondPermission: () => {},
		onEvent: off,
		onPermissionRequest: off,
		onPermissionResolved: off,
	};
	const local = createLocalLanNavigation({ ...backend, querySessionProjects: () => catalog.projects() });
	const token = Buffer.from("navigation-test").toString("base64url");
	const config = new LanConfigService(join(fixture.root, "lan-observer.json"));
	const server = new LanObserverServer(backend, config, { pageHtml: "", navigation: local });
	const lease = createServer();
	await new Promise<void>((resolve) => lease.listen(0, "127.0.0.1", resolve));
	const port = (lease.address() as { port: number }).port;
	await new Promise<void>((resolve) => lease.close(() => resolve()));
	await config.save({ enabled: true, port, token });
	const get = (path: string, params = {}) =>
		fetch(`http://127.0.0.1:${server.status().port}${path}?${new URLSearchParams({ t: token, ...params })}`);
	try {
		await catalog.refresh();
		await server.start();
		const path = "/api/navigation";
		expect((await get(path, { t: "invalid" })).status).toBe(401);
		const list = async () => {
			const res = await get(path);
			expect(res.status).toBe(200);
			return ((await res.json()) as LanNavigationProjects).projects;
		};
		const projects = await list();
		expect(projects.map(({ name }) => name)).toEqual(["Daily chat", "same", "same", "empty-project"]);
		const [daily, pinned, main, vacant] = projects;
		if (!daily || !pinned || !main || !vacant) throw new Error("Expected four project groups");
		expect(vacant.canCreate).toBe(true);
		expect(main.id).not.toBe(pinned.id);
		expect([pinned.ordinal, main.ordinal]).toEqual([1, 2]);
		expect(JSON.stringify(projects)).not.toMatch(/\/|remote|hidden/);
		expect(await local.resolveProject(main.id)).toMatchObject({ cwd: a });
		expect(await local.resolveProject(pinned.id)).toMatchObject({ cwd: b });
		const sessionPath = (id: string) => `${path}/${id}/sessions`;
		const page = async (id: string, cursor?: string) => {
			const res = await get(sessionPath(id), cursor ? { cursor } : {});
			expect(res.status).toBe(200);
			return (await res.json()) as LanNavigationPage;
		};
		expect((await page(vacant.id)).sessions).toEqual([]);
		expect((await page(daily.id)).sessions.map(({ sessionId }) => sessionId)).toEqual(["daily-1"]);
		expect((await page(pinned.id)).sessions.map(({ sessionId }) => sessionId)).toEqual(["b-1"]);
		const first = await page(main.id);
		expect(first.sessions).toHaveLength(20);
		expect(first.sessions.slice(0, 2)).toMatchObject([
			{ sessionId: "a-1", status: "approval" },
			{ sessionId: "a-23", status: "working" },
		]);
		expect(first.nextCursor).toMatch(/^[\w-]+$/);
		expect((await get(sessionPath(pinned.id), { cursor: first.nextCursor })).status).toBe(409);
		const last = await page(main.id, first.nextCursor);
		const ids = [...first.sessions, ...last.sessions];
		expect(ids.every((session) => session.projectId === main.id && !Object.hasOwn(session, "cwd"))).toBe(
			true,
		);
		expect(new Set(ids.map(({ sessionId }) => sessionId)).size).toBe(23);
		expect(last.nextCursor).toBeUndefined();
		expect(await (await get(`${path}/session`, { sessionId: "a-2" })).json()).toEqual({ projectId: main.id });
		expect(await (await get(`${path}/session`, { sessionId: "hidden-1" })).json()).toEqual({
			projectId: null,
		});
		expect((await get("/api/sessions/hidden-1/transcript")).status).toBe(200);
		expect((await get(`${path}/session`, { sessionId: remote })).status).toBe(404);
		await writeFile(file("a-23"), "broken");
		await catalog.refresh();
		const failed = await get(sessionPath(main.id));
		expect(failed.status).toBe(503);
		expect(await failed.json()).toEqual({ error: "catalog unavailable" });
		await save("a-23", a, 26);
		await save("b-1", b, 28);
		await catalog.refresh();
		expect((await page(main.id)).sessions[1]?.sessionId).toBe("a-23");
		expect(await list()).toEqual(projects);
		const resolver = new LanNavigationDirectory(backend, local);
		const original = await resolver.resolveWritableTarget(main.id);
		expect(original?.directoryIdentity).toBeTruthy();
		await rename(a, `${a}-original`);
		expect(await resolver.resolveWritableTarget(main.id)).toBeUndefined();
		expect((await list()).find(({ id }) => id === main.id)?.canCreate).toBe(false);
		await mkdir(a);
		const replaced = await resolver.resolveWritableTarget(main.id);
		expect(replaced?.directoryIdentity).toBeTruthy();
		expect(replaced?.directoryIdentity).not.toBe(original?.directoryIdentity);
		await writeFile(prefsPath, JSON.stringify({ ...preferences, hiddenProjects: [hidden, a] }));
		expect(await local.resolveProject(main.id)).toBeUndefined();
		expect((await get(sessionPath(main.id))).status).toBe(404);
	} finally {
		await server.stop();
		await catalog.dispose();
	}
});

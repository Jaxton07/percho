import {
	type EnvironmentUiState,
	environmentEntityKey,
	LOCAL_ENVIRONMENT,
	parseEnvironmentUiState,
	type SessionMeta,
} from "@percho/shared";
import { beforeEach, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
	stored: null as unknown,
	read: vi.fn(),
	save: vi.fn(),
	pick: vi.fn(),
	trust: vi.fn(),
	verify: vi.fn(),
	queryProjects: vi.fn(),
	deleted: vi.fn(),
	stopped: vi.fn(),
	closed: vi.fn(),
}));
vi.mock("../api", () => ({
	getPi: () => ({
		loadEnvironmentUiState: fixture.read,
		saveEnvironmentUiState: fixture.save,
		saveUiState: async () => {},
		pickDirectory: fixture.pick,
	}),
}));
vi.mock("../environment-api", () => ({
	getExecutionApi: () => ({
		ensureProjectTrust: fixture.trust,
		verifySessionCatalog: fixture.verify,
		querySessionProjects: fixture.queryProjects,
		getDailyDir: async () => null,
		deleteSessionProject: fixture.deleted,
		deleteSession: fixture.deleted,
		closeSession: fixture.closed,
		abort: fixture.stopped,
	}),
}));
const meta: SessionMeta = {
	sessionId: "kept",
	cwd: "/project",
	sessionFile: "/history/kept.jsonl",
	name: "Original conversation",
	active: false,
	messageCount: 2,
	createdAt: 10,
	modifiedAt: 20,
};
const original = () => {
	const parsed = parseEnvironmentUiState({
		version: 1,
		projects: ["/project", "/other"],
		pinnedSessions: ["kept"],
		pinnedProjects: ["/project"],
		expandedGroups: ["/project"],
		expandedGroupsTouched: true,
		lastCwd: "/project",
		workspace: {
			members: [{ file: meta.sessionFile, sessionId: meta.sessionId }],
			activeFile: null,
			recentFile: meta.sessionFile,
		},
		catalog: [
			meta,
			{ ...meta, sessionId: "archived", sessionFile: "/history/archived.jsonl", archivedAt: 25 },
		],
	});
	if (!parsed) throw new Error("Invalid isolated navigation fixture");
	return parsed;
};
function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (error: Error) => void;
	const promise = new Promise<T>((yes, no) => {
		resolve = yes;
		reject = no;
	});
	return { promise, resolve, reject };
}
async function boot() {
	const navigation = await import("./environment-ui-restore");
	const catalog = (await import("./session-catalog")).useSessionCatalogStore;
	await navigation.initEnvironmentUiState();
	await navigation.finishNavigationRestore();
	await navigation.flushEnvironmentUiState();
	return {
		navigation,
		catalog,
		projects: (await import("./projects")).useProjectsStore,
		visibility: await import("./project-visibility"),
		workspace: (await import("./session-workspace")).useSessionWorkspaceStore,
		prefs: (await import("./ui-preferences")).useUiPreferencesStore,
		sessions: (await import("./sessions")).useSessionsStore,
	};
}
beforeEach(() => {
	vi.resetModules();
	vi.clearAllMocks();
	const values = new Map<string, string>();
	vi.stubGlobal("localStorage", {
		getItem: (key: string) => values.get(key) ?? null,
		setItem: (key: string, value: string) => values.set(key, value),
		removeItem: (key: string) => values.delete(key),
	});
	fixture.stored = original();
	fixture.read.mockImplementation(async () => structuredClone(fixture.stored));
	fixture.save.mockImplementation(async ({ state }: { state: EnvironmentUiState }) => {
		fixture.stored = structuredClone(state);
	});
	fixture.pick.mockResolvedValue("/project");
	fixture.trust.mockResolvedValue(false);
	fixture.verify.mockResolvedValue([]);
	fixture.queryProjects.mockResolvedValue({ projects: [], complete: true, revision: "empty", errors: 0 });
});

it("writes the unpinned legacy order on cold start and restores it before later discoveries", async () => {
	fixture.stored = { ...original(), hiddenProjects: ["/hidden"], pinnedProjects: ["/older", "/project"] };
	const projects = (...entries: [string, number][]) => ({
		projects: entries.map(([cwd, lastActive]) => ({ cwd, lastActive, sessionCount: 1 })),
		complete: true,
		revision: JSON.stringify(entries),
		errors: 0,
	});
	fixture.queryProjects.mockResolvedValue(projects(["/older", 1], ["/hidden", 5], ["/recent", 4]));
	await boot();
	expect(fixture.stored).toMatchObject({
		projectOrder: ["/other", "/project", "/hidden", "/recent", "/older"],
	});

	vi.resetModules();
	const restarted = await boot();
	fixture.queryProjects.mockResolvedValue(projects(["/older", 100], ["/recent", 4], ["/new", 7]));
	await restarted.catalog.getState().loadProjects(LOCAL_ENVIRONMENT);
	await restarted.navigation.flushEnvironmentUiState();
	expect(fixture.stored).toMatchObject({
		projectOrder: ["/new", "/other", "/project", "/hidden", "/recent", "/older"],
	});

	fixture.pick.mockResolvedValueOnce("/hidden");
	await restarted.projects.getState().addProject();
	expect(fixture.stored).toMatchObject({
		hiddenProjects: [],
		projectOrder: ["/new", "/other", "/project", "/hidden", "/recent", "/older"],
	});
});

it("saves preferences while waiting for a trustworthy legacy order, then migrates only once", async () => {
	fixture.queryProjects.mockRejectedValueOnce(new Error("first read failed"));
	const app = await boot();
	expect(fixture.stored).not.toHaveProperty("projectOrder");
	app.prefs.getState().setExpandedGroups(["/other"]);
	await app.navigation.flushEnvironmentUiState();
	expect(fixture.stored).toMatchObject({ expandedGroups: ["/other"] });
	expect(fixture.stored).not.toHaveProperty("projectOrder");

	const summary = (cwd: string, lastActive: number) => ({
		cwd,
		lastActive,
		sessionCount: 1,
		archivedCount: 0,
	});
	fixture.queryProjects.mockResolvedValueOnce({
		projects: [summary("/partial", 99)],
		revision: "scanning",
		complete: false,
		errors: 0,
		scan: { id: "scan", startedAt: 1 },
	});
	await app.catalog.getState().loadProjects(LOCAL_ENVIRONMENT);
	await app.navigation.flushEnvironmentUiState();
	expect(fixture.stored).not.toHaveProperty("projectOrder");

	fixture.queryProjects.mockResolvedValueOnce({
		projects: [],
		revision: "discovery-failure",
		complete: false,
		errors: 1,
		diagnostics: { errors: 1, reasons: { discovery: 1 } },
	});
	await app.catalog.getState().loadProjects(LOCAL_ENVIRONMENT);
	await app.navigation.flushEnvironmentUiState();
	expect(fixture.stored).not.toHaveProperty("projectOrder");

	fixture.queryProjects.mockResolvedValueOnce({
		projects: [summary("/earlier", 1), summary("/later", 9)],
		revision: "settled",
		complete: false,
		errors: 1,
		diagnostics: { errors: 1, reasons: { unreadable: 1 } },
	});
	await app.catalog.getState().loadProjects(LOCAL_ENVIRONMENT);
	await app.navigation.flushEnvironmentUiState();
	expect(fixture.stored).toMatchObject({ projectOrder: ["/other", "/project", "/later", "/earlier"] });
	fixture.queryProjects.mockResolvedValueOnce({
		projects: [summary("/earlier", 100), summary("/later", 9), summary("/new", 1)],
		revision: "next",
		complete: true,
		errors: 0,
	});
	await app.catalog.getState().loadProjects(LOCAL_ENVIRONMENT);
	await app.navigation.flushEnvironmentUiState();
	expect(fixture.stored).toMatchObject({
		projectOrder: ["/new", "/other", "/project", "/later", "/earlier"],
	});
});

it("removal keeps history, archives, workspace and preferences, survives reboot and explicit local add restores it", async () => {
	const app = await boot();
	expect(app.prefs.getState().pinnedProjects).toEqual(["/project"]);
	expect(app.projects.getState().allSessions.find((s) => s.sessionId === "archived")?.archivedAt).toBe(25);
	const before = structuredClone(app.projects.getState().allSessions);
	const addedBefore = [...app.projects.getState().addedProjects];
	const members = structuredClone(app.workspace.getState().members);
	expect(await app.projects.getState().removeProject("/project")).toBe(true);
	expect(app.projects.getState().allSessions).toEqual(before);
	expect(app.projects.getState().addedProjects).toEqual(addedBefore);
	expect(app.workspace.getState().members).toEqual(members);
	expect(app.prefs.getState().pinnedProjects).toEqual(["/project"]);
	expect(app.prefs.getState().pinnedSessions).toEqual(["kept"]);
	expect(app.prefs.getState().lastCwd).toBe("/project");
	expect((fixture.stored as EnvironmentUiState).hiddenProjects).toEqual(["/project"]);
	expect(fixture.deleted).not.toHaveBeenCalled();
	expect(fixture.stopped).not.toHaveBeenCalled();
	expect(fixture.closed).not.toHaveBeenCalled();
	vi.resetModules();
	const restarted = await boot();
	expect(restarted.visibility.isProjectHidden("/project")).toBe(true);
	expect(restarted.projects.getState().allSessions).toEqual(before);
	await restarted.projects.getState().addProject();
	expect(restarted.visibility.isProjectHidden("/project")).toBe(false);
	expect((fixture.stored as EnvironmentUiState).hiddenProjects).toEqual([]);
	expect(restarted.projects.getState().allSessions).toEqual(before);
	expect(fixture.trust).toHaveBeenCalled(); // A false result does not become a new display gate.
});
it("a failed old write does not falsely reject or roll back the newer local add", async () => {
	const app = await boot();
	const gate = deferred<void>(),
		started = deferred<void>();
	fixture.save.mockImplementationOnce(async () => {
		started.resolve();
		await gate.promise;
	});
	const removal = app.projects.getState().removeProject("/project");
	const addition = app.projects.getState().addProject();
	await started.promise;
	expect(app.visibility.isProjectHidden("/project")).toBe(false);
	gate.reject(new Error("old save failed"));
	expect(await removal).toBe(false);
	await addition;
	await app.navigation.flushEnvironmentUiState();
	expect(app.visibility.isProjectHidden("/project")).toBe(false);
	expect((fixture.stored as EnvironmentUiState).hiddenProjects).toEqual([]);
	expect(app.projects.getState().selectedCwd).toBe("/project");
});
it("new add failure restores the older removal actually acknowledged after the new intent", async () => {
	const app = await boot();
	const gate = deferred<void>(),
		started = deferred<void>();
	fixture.save.mockImplementationOnce(async ({ state }: { state: EnvironmentUiState }) => {
		started.resolve();
		await gate.promise;
		fixture.stored = structuredClone(state);
	});
	fixture.save.mockRejectedValueOnce(new Error("new add save failed"));
	const removal = app.projects.getState().removeProject("/project");
	const addition = app.projects.getState().addProject();
	await started.promise;
	expect(app.visibility.isProjectHidden("/project")).toBe(false);
	gate.resolve();
	expect(await removal).toBe(false);
	await addition;
	await app.navigation.flushEnvironmentUiState();
	expect(app.visibility.isProjectHidden("/project")).toBe(true);
	expect(app.visibility.isProjectHidden("/other")).toBe(false);
	expect((fixture.stored as EnvironmentUiState).hiddenProjects).toEqual(["/project"]);
	expect(app.projects.getState().allSessions.find((s) => s.sessionId === "archived")?.archivedAt).toBe(25);
});

it.each(["sidebar", "draft"])(
	"a late %s picker result cannot change a newer navigation or restore a hidden project",
	async (entry) => {
		const initial = original();
		initial.hiddenProjects = ["/project"];
		fixture.stored = initial;
		const app = await boot(),
			picker = deferred<string>();
		fixture.pick.mockReturnValueOnce(picker.promise);
		const adding =
			entry === "sidebar" ? app.projects.getState().addProject() : app.sessions.getState().pickDirectory();
		app.sessions.getState().activateNewSessionDraftForCwd("/other");
		app.projects.getState().select("/other");
		picker.resolve("/project");
		await adding;
		await app.navigation.flushEnvironmentUiState();
		expect(app.visibility.isProjectHidden("/project")).toBe(true);
		expect(app.sessions.getState().newSessionDraft?.cwd).toBe("/other");
		expect(app.projects.getState().selectedCwd).toBe("/other");
	},
);
it("an accepted add may finish saving without taking back a newer selection", async () => {
	const initial = original();
	initial.hiddenProjects = ["/project"];
	fixture.stored = initial;
	const app = await boot(),
		gate = deferred<void>(),
		started = deferred<void>();
	fixture.save.mockImplementationOnce(async ({ state }: { state: EnvironmentUiState }) => {
		started.resolve();
		await gate.promise;
		fixture.stored = structuredClone(state);
	});
	const adding = app.projects.getState().addProject();
	await started.promise;
	expect(app.visibility.isProjectHidden("/project")).toBe(false);
	app.sessions.getState().activateNewSessionDraftForCwd("/other");
	app.projects.getState().select("/other");
	gate.resolve();
	await adding;
	await app.navigation.flushEnvironmentUiState();
	expect(app.visibility.isProjectHidden("/project")).toBe(false);
	expect(app.projects.getState().selectedCwd).toBe("/other");
	expect(app.sessions.getState().newSessionDraft?.cwd).toBe("/other");
});

it("non-navigation cache summaries never become project choices or lose their read-only meaning", async () => {
	const snapshot = original();
	snapshot.catalog.push({
		...meta,
		sessionId: "inspection",
		sessionFile: "/history/inspection.jsonl",
		cwd: "/inspection-only",
		readOnly: true,
	});
	snapshot.catalog.push({
		...meta,
		sessionId: "old-archive",
		sessionFile: "/history/old-archive.jsonl",
		cwd: "/archived-only",
		archivedAt: 30,
		archiveRevision: 1,
	});
	fixture.stored = snapshot;
	const app = await boot(),
		{ deriveProjects } = await import("./projects");
	const choices = deriveProjects({
		...app.projects.getState(),
		hiddenProjects: app.visibility.useProjectVisibilityStore.getState().hiddenProjects,
	}).map((p) => p.cwd);
	expect(choices).not.toContain("/inspection-only");
	expect(choices).not.toContain("/archived-only");
	expect(app.projects.getState().allSessions.find((s) => s.sessionId === "inspection")?.readOnly).toBe(true);
	expect((fixture.stored as EnvironmentUiState).catalog.some((s) => s.sessionId === "inspection")).toBe(
		false,
	);
	expect(
		(fixture.stored as EnvironmentUiState).catalog.find((s) => s.sessionId === "old-archive")?.archivedAt,
	).toBe(30);
	expect(fixture.deleted).not.toHaveBeenCalled();
});

it("offline remote removal survives navigation reload, reconnect and metadata updates without affecting the local same path", async () => {
	const environment = {
		kind: "ssh" as const,
		connectionId: "retained-remote",
		environmentId: "retained-server",
	};
	const cwd = environmentEntityKey(environment, "/project"),
		remoteMeta = {
			...meta,
			cwd,
			sessionId: environmentEntityKey(environment, "remote-kept"),
			sessionFile: environmentEntityKey(environment, "/history/remote-kept.jsonl"),
		};
	const snapshot = original();
	snapshot.projects.push(cwd);
	snapshot.catalog.push(remoteMeta);
	fixture.stored = snapshot;
	const app = await boot();
	expect(await app.projects.getState().removeProject(cwd)).toBe(true);
	expect(app.visibility.isProjectHidden(cwd)).toBe(true);
	expect(app.visibility.isProjectHidden("/project")).toBe(false);
	expect((fixture.stored as EnvironmentUiState).hiddenProjects).toEqual([cwd]);
	expect(app.projects.getState().allSessions.some((s) => s.sessionId === remoteMeta.sessionId)).toBe(true);
	vi.resetModules();
	const restarted = await boot();
	expect(restarted.visibility.isProjectHidden(cwd)).toBe(true);
	const { useRemoteConnectionStore } = await import("./remote-connection");
	useRemoteConnectionStore.setState((state) => ({
		status: { ...state.status, state: "connected", environment },
	}));
	restarted.projects.getState().mergeKnownSessions([{ ...remoteMeta, name: "Changed after reconnect" }]);
	await restarted.navigation.flushEnvironmentUiState();
	expect(restarted.visibility.isProjectHidden(cwd)).toBe(true);
	expect((fixture.stored as EnvironmentUiState).hiddenProjects).toEqual([cwd]);
	expect(await restarted.visibility.restoreProject(cwd, restarted.visibility.beginProjectAddition())).toBe(
		true,
	);
	expect(restarted.visibility.isProjectHidden(cwd)).toBe(false);
	expect(restarted.visibility.isProjectHidden("/project")).toBe(false);
	expect(fixture.deleted).not.toHaveBeenCalled();
	expect(fixture.stopped).not.toHaveBeenCalled();
	expect(fixture.closed).not.toHaveBeenCalled();
});

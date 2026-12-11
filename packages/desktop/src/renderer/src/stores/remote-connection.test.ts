import { type EnvironmentRef, environmentEntityKey } from "@percho/shared";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
	disconnect: vi.fn(),
	preflight: vi.fn(),
	remoteAdd: vi.fn(),
	remoteForget: vi.fn(),
	closeSettings: vi.fn(),
	getCatalog: vi.fn(),
	getStatus: vi.fn(),
	onCatalog: vi.fn(),
	onStatus: vi.fn(),
	validate: vi.fn(),
	trust: vi.fn(),
	add: vi.fn(),
	select: vi.fn(),
	draft: vi.fn(),
	target: null as string | null,
}));
vi.mock("../api", () => ({
	getPi: () => ({
		remoteDisconnect: fixture.disconnect,
		remotePreflight: fixture.preflight,
		remoteAdd: fixture.remoteAdd,
		remoteForget: fixture.remoteForget,
		remoteGetCatalog: fixture.getCatalog,
		remoteGetStatus: fixture.getStatus,
		onRemoteCatalog: fixture.onCatalog,
		onRemoteConnectionStatus: fixture.onStatus,
		forEnvironment: () => ({ validateProjectDirectory: fixture.validate, ensureProjectTrust: fixture.trust }),
	}),
}));
vi.mock("./projects", () => ({
	useProjectsStore: {
		getState: () => ({ addKnownProject: fixture.add, select: fixture.select, load: vi.fn() }),
	},
}));
vi.mock("./sessions", () => ({
	invalidateEnvironmentModelLoads: vi.fn(),
	invalidateEnvironmentSessions: vi.fn(),
	resolveVerifiedUnloads: vi.fn(),
	synchronizeEnvironmentSessions: vi.fn(),
	useSessionsStore: {
		getState: () => ({ activateNewSessionDraftForCwd: fixture.draft, loadModels: vi.fn() }),
	},
}));
vi.mock("./interactions", () => ({
	useInteractionStore: {
		getState: () => ({
			setTrustTarget: (target: { cwd: string } | null) => {
				fixture.target = target?.cwd ?? null;
			},
		}),
	},
	trackProjectTrustRequest: () => () => {},
}));

vi.mock("./toasts", () => ({ pushToast: vi.fn() }));
vi.mock("./settings", () => ({
	invalidateRemoteModelCatalog: vi.fn(),
	useSettingsStore: { getState: () => ({ setOpen: fixture.closeSettings }), subscribe: () => () => {} },
}));

import {
	configureProjectVisibilityPersistence,
	hideProject,
	useProjectVisibilityStore,
} from "./project-visibility";
import { initRemoteConnectionBridge, useRemoteConnectionStore } from "./remote-connection";
import { resumeEnvironmentEvents } from "./session-event-boundary";
import { claimActivation, noteUserIntent } from "./session-navigation";
import { invalidateEnvironmentSessions, synchronizeEnvironmentSessions } from "./sessions";
import { pushToast } from "./toasts";

const environment: EnvironmentRef = { kind: "ssh", connectionId: "company", environmentId: "data" };
beforeEach(() => {
	vi.clearAllMocks();
	fixture.target = null;
	useProjectVisibilityStore.setState({ hiddenProjects: [] });
	let confirmed: string[] = [];
	configureProjectVisibilityPersistence({
		save: async () => {
			confirmed = [...useProjectVisibilityStore.getState().hiddenProjects];
			return { hiddenProjects: confirmed };
		},
		confirmed: () => confirmed,
	});
	fixture.validate.mockResolvedValue("/literal %2F [project] ");
	fixture.trust.mockResolvedValue(true);
	useRemoteConnectionStore.setState({
		status: { revision: 1, state: "connected", environment, alias: "company" },
	});
});
afterEach(() => {
	const store = useRemoteConnectionStore.getState();
	store.accept({ revision: store.status.revision + 1, state: "disconnected" });
	resumeEnvironmentEvents(environment);
	if (vi.isFakeTimers()) vi.useRealTimers();
});

it("treats a confirmed read-only missing Node result as actionable, not an error", async () => {
	useRemoteConnectionStore.setState({
		catalog: {
			epoch: "run",
			revision: 1,
			records: [{ connectionId: "company", alias: "company", revision: 1 }],
			lastSuccessfulConnectionId: null,
		},
		status: { epoch: "run", generation: 1, revision: 1, state: "checking", connectionId: "company" },
	});
	fixture.preflight.mockResolvedValueOnce(null);
	fixture.getStatus.mockResolvedValueOnce({
		epoch: "run",
		generation: 2,
		revision: 2,
		state: "disconnected",
		connectionId: "company",
		nodePreparationNeeded: true,
	});
	await expect(
		useRemoteConnectionStore.getState().preflight({ epoch: "run", generation: 1, connectionId: "company" }),
	).resolves.toBeUndefined();
	expect(useRemoteConnectionStore.getState().status.nodePreparationNeeded).toBe(true);
	expect(pushToast).not.toHaveBeenCalled();
});

it("does not announce a restart when an automatic update connects", () => {
	useRemoteConnectionStore.setState({
		catalog: { epoch: "", revision: -1, records: [], lastSuccessfulConnectionId: null },
		status: {
			revision: 1,
			state: "connecting",
			connectionId: "company",
			environment,
			instanceId: "old",
			phase: "attaching",
			runtimeUpdate: { fromReleaseId: "0.6", toReleaseId: "0.7" },
		},
	});
	useRemoteConnectionStore
		.getState()
		.accept({ revision: 2, state: "connected", connectionId: "company", environment, instanceId: "new" });
	expect(pushToast).not.toHaveBeenCalledWith("warning", "remote.restarted");
});

it("still reports an unexpected restart when version checking did not upgrade the runtime", () => {
	useRemoteConnectionStore.setState({
		catalog: { epoch: "", revision: -1, records: [], lastSuccessfulConnectionId: null },
		status: {
			revision: 1,
			state: "connecting",
			environment,
			instanceId: "old",
			runtimeUpdate: { fromReleaseId: "v0.7.3", toReleaseId: "v0.7.3" },
		},
	});
	useRemoteConnectionStore.getState().accept({
		revision: 2,
		state: "connected",
		environment,
		instanceId: "new",
		runtimeUpdate: { fromReleaseId: "v0.7.3", toReleaseId: "v0.7.3" },
	});
	expect(pushToast).toHaveBeenCalledWith("warning", "remote.restarted");
});

describe("remote command capture", () => {
	it("does not forget a connection before its learned directory classification is saved", async () => {
		const { onDailyDirectoriesChanged } = await import("../lib/daily");
		let release!: () => void;
		const saved = new Promise<void>((resolve) => {
			release = resolve;
		});
		const off = onDailyDirectoriesChanged(() => saved);
		try {
			const catalog = { epoch: "forget-run", revision: 1, records: [], lastSuccessfulConnectionId: null };
			useRemoteConnectionStore.setState({ catalog });
			fixture.remoteForget.mockResolvedValueOnce({ ...catalog, revision: 2 });
			const pending = useRemoteConnectionStore
				.getState()
				.forget({ epoch: "forget-run", generation: 0, connectionId: "company", recordRevision: 1 });
			expect(fixture.remoteForget).not.toHaveBeenCalled();
			release();
			await pending;
			expect(fixture.remoteForget).toHaveBeenCalledTimes(1);
		} finally {
			off();
		}
	});

	it("keeps a connection when the classification cannot be persisted", async () => {
		const { onDailyDirectoriesChanged } = await import("../lib/daily");
		const off = onDailyDirectoriesChanged(async () => {
			throw new Error("save failed");
		});
		try {
			await expect(
				useRemoteConnectionStore
					.getState()
					.forget({ epoch: "forget-run", generation: 0, connectionId: "company", recordRevision: 1 }),
			).rejects.toThrow("save failed");
			expect(fixture.remoteForget).not.toHaveBeenCalled();
		} finally {
			off();
		}
	});
	it("reads the fresh result and retains each host's last check without borrowing another host's data", async () => {
		const catalog = {
			epoch: "run",
			revision: 1,
			records: [
				{ connectionId: "a", alias: "alpha", revision: 0 },
				{ connectionId: "b", alias: "beta", revision: 0 },
			],
			lastSuccessfulConnectionId: null,
		};
		const status = {
			epoch: "run",
			revision: 1,
			generation: 1,
			connectionId: "a",
			state: "disconnected" as const,
		};
		const preflight = {
			alias: "alpha",
			target: { hostname: "fresh-a", user: "dev", port: "2222" },
			uid: 1000,
			home: "/home/dev",
			node: "/usr/bin/node",
			nodeVersion: "22.19.0",
			platform: "linux",
			arch: "arm64",
			glibc: "2.35",
			commands: { sh: true, tar: true, sha256sum: true, flock: true, setsid: true },
			installed: true,
			agentDir: "/home/dev/.percho/agent",
			installedReleaseId: "v2.0.0",
		};
		useRemoteConnectionStore.setState({ catalog, status });
		fixture.preflight.mockResolvedValueOnce(preflight);
		fixture.getStatus.mockResolvedValueOnce({ ...status, generation: 2, revision: 3, preflight });
		await useRemoteConnectionStore.getState().preflight({ epoch: "run", generation: 1, connectionId: "a" });
		expect(useRemoteConnectionStore.getState().status.preflight?.target.hostname).toBe("fresh-a");
		expect(useRemoteConnectionStore.getState().getLastCheck("a")?.installedReleaseId).toBe("v2.0.0");
		useRemoteConnectionStore.getState().accept({ ...status, connectionId: "b", generation: 3, revision: 4 });
		expect(useRemoteConnectionStore.getState().getLastCheck("a")?.target.hostname).toBe("fresh-a");
		expect(useRemoteConnectionStore.getState().getLastCheck("b")).toBeUndefined();
		useRemoteConnectionStore
			.getState()
			.accept({ ...status, revision: 2, preflight: { ...preflight, installedReleaseId: "old" } });
		expect(useRemoteConnectionStore.getState().getLastCheck("a")?.installedReleaseId).toBe("v2.0.0");
		const otherRecord = catalog.records[1];
		assert(otherRecord);
		useRemoteConnectionStore.getState().acceptCatalog({ ...catalog, revision: 2, records: [otherRecord] });
		expect(useRemoteConnectionStore.getState().getLastCheck("a")).toBeUndefined();
	});
	it.each([true, false])(
		"refreshes the catalog after a lost add response (saved=%s) without replaying",
		async (saved) => {
			const catalog = { epoch: "run", revision: 1, records: [], lastSuccessfulConnectionId: null };
			const refreshed = {
				...catalog,
				revision: 2,
				records: saved ? [{ connectionId: "saved", alias: "new-host", revision: 0 }] : [],
			};
			useRemoteConnectionStore.setState({
				catalog,
				status: { epoch: "run", revision: 1, generation: 2, state: "disconnected" },
			});
			const lost = new Error("IPC response lost");
			fixture.remoteAdd.mockRejectedValueOnce(lost);
			fixture.getCatalog.mockResolvedValueOnce(refreshed);
			await expect(useRemoteConnectionStore.getState().add("new-host")).rejects.toBe(lost);
			expect(fixture.getCatalog).toHaveBeenCalledTimes(1);
			expect(useRemoteConnectionStore.getState().catalog).toEqual(refreshed);
			expect(fixture.remoteAdd).toHaveBeenCalledTimes(1);
			expect(fixture.preflight).not.toHaveBeenCalled();
			expect(fixture.disconnect).not.toHaveBeenCalled();
			expect(useRemoteConnectionStore.getState().status.state).toBe("disconnected");
		},
	);

	it("saves a record with the observed catalog and slot without connecting", async () => {
		const catalog = { epoch: "run", revision: 1, records: [], lastSuccessfulConnectionId: null };
		const updated = {
			...catalog,
			revision: 2,
			records: [{ connectionId: "saved", alias: "host", revision: 1 }],
		};
		useRemoteConnectionStore.setState({
			catalog,
			status: { revision: 1, state: "disconnected", epoch: "run", generation: 3 },
		});
		fixture.remoteAdd.mockResolvedValueOnce({ connectionId: "saved", catalog: updated });
		await expect(useRemoteConnectionStore.getState().add("host")).resolves.toBe("saved");
		expect(fixture.remoteAdd).toHaveBeenCalledWith({
			epoch: "run",
			generation: 3,
			catalogRevision: 1,
			alias: "host",
		});
		expect(useRemoteConnectionStore.getState().catalog).toEqual(updated);
	});
	it("passes the confirmed command unchanged after the slot changes", async () => {
		const command = { epoch: "run", generation: 1, connectionId: "old" };
		fixture.disconnect.mockRejectedValueOnce(new Error("stale"));
		useRemoteConnectionStore.setState({
			status: { revision: 4, state: "connected", epoch: "run", generation: 2, connectionId: "new" },
		});
		await expect(useRemoteConnectionStore.getState().disconnect(command)).rejects.toThrow("stale");
		expect(fixture.disconnect).toHaveBeenCalledWith(command);
	});
	it("captures the exact saved record and observed slot generation", () => {
		useRemoteConnectionStore.setState({
			catalog: {
				epoch: "run",
				revision: 2,
				records: [{ connectionId: "saved", alias: "host", revision: 1 }],
				lastSuccessfulConnectionId: null,
			},
			status: { revision: 3, state: "disconnected", epoch: "run", generation: 7 },
		});
		expect(useRemoteConnectionStore.getState().capture("saved")).toEqual({
			epoch: "run",
			generation: 7,
			connectionId: "saved",
		});
		expect(() => useRemoteConnectionStore.getState().capture("host")).toThrow();
	});
});

describe("remote bridge", () => {
	it("retains initialization failures for display", async () => {
		fixture.onCatalog.mockReturnValue(() => {});
		fixture.onStatus.mockReturnValue(() => {});
		fixture.getCatalog.mockRejectedValueOnce(new Error("catalog failed"));
		fixture.getStatus.mockRejectedValueOnce(new Error("status failed"));
		useRemoteConnectionStore.setState({
			catalog: { epoch: "", revision: -1, records: [], lastSuccessfulConnectionId: null },
			status: { revision: -1, state: "disconnected" },
		});
		const off = initRemoteConnectionBridge();
		await Promise.resolve();
		await Promise.resolve();
		expect(useRemoteConnectionStore.getState().catalog.error).toContain("catalog failed");
		expect(useRemoteConnectionStore.getState().status.error).toContain("status failed");
		off();
	});
	it("does not let late baselines replace newer catalog and status events", async () => {
		let catalogEvent!: (value: ReturnType<typeof useRemoteConnectionStore.getState>["catalog"]) => void;
		let statusEvent!: (value: ReturnType<typeof useRemoteConnectionStore.getState>["status"]) => void;
		let finishCatalog!: (value: ReturnType<typeof useRemoteConnectionStore.getState>["catalog"]) => void;
		let finishStatus!: (value: ReturnType<typeof useRemoteConnectionStore.getState>["status"]) => void;
		fixture.onCatalog.mockImplementation((fn) => {
			catalogEvent = fn;
			return () => {};
		});
		fixture.onStatus.mockImplementation((fn) => {
			statusEvent = fn;
			return () => {};
		});
		fixture.getCatalog.mockReturnValue(
			new Promise((resolve) => {
				finishCatalog = resolve;
			}),
		);
		fixture.getStatus.mockReturnValue(
			new Promise((resolve) => {
				finishStatus = resolve;
			}),
		);
		useRemoteConnectionStore.setState({
			catalog: { epoch: "", revision: -1, records: [], lastSuccessfulConnectionId: null },
			status: { revision: -1, state: "disconnected" },
		});
		const off = initRemoteConnectionBridge();
		const catalog = { epoch: "run", revision: 2, records: [], lastSuccessfulConnectionId: null };
		catalogEvent(catalog);
		statusEvent({ epoch: "run", generation: 2, revision: 2, state: "disconnected" });
		finishCatalog({ ...catalog, revision: 1 });
		finishStatus({ epoch: "run", generation: 1, revision: 1, state: "disconnected" });
		await Promise.resolve();
		expect(useRemoteConnectionStore.getState().catalog.revision).toBe(2);
		expect(useRemoteConnectionStore.getState().status.generation).toBe(2);
		off();
	});
});

describe("remote synchronization recovery", () => {
	it("retries a failed read-only summary with a fresh generation, without unpausing failed state", async () => {
		vi.useFakeTimers();
		vi.mocked(invalidateEnvironmentSessions).mockReturnValueOnce(1).mockReturnValueOnce(2);
		vi.mocked(synchronizeEnvironmentSessions)
			.mockRejectedValueOnce(new Error("temporary summary failure"))
			.mockResolvedValueOnce(undefined);
		useRemoteConnectionStore.setState({ status: { revision: 1, state: "disconnected" } });
		useRemoteConnectionStore.getState().accept({ revision: 2, state: "connected", environment });
		await Promise.resolve();
		expect(synchronizeEnvironmentSessions).toHaveBeenCalledWith(environment, 1, expect.any(Function));
		await vi.advanceTimersByTimeAsync(1000);
		expect(synchronizeEnvironmentSessions).toHaveBeenLastCalledWith(environment, 2, expect.any(Function));
		expect(synchronizeEnvironmentSessions).toHaveBeenCalledTimes(2);
	});
	it("cancels a pending retry when the connection disappears without an environment", async () => {
		vi.useFakeTimers();
		vi.mocked(synchronizeEnvironmentSessions).mockRejectedValueOnce(new Error("offline"));
		useRemoteConnectionStore.setState({ status: { revision: 1, state: "disconnected" } });
		useRemoteConnectionStore.getState().accept({ revision: 2, state: "connected", environment });
		await Promise.resolve();
		useRemoteConnectionStore.getState().accept({ revision: 3, state: "disconnected" });
		await vi.advanceTimersByTimeAsync(30_000);
		expect(synchronizeEnvironmentSessions).toHaveBeenCalledTimes(1);
		expect(invalidateEnvironmentSessions).toHaveBeenLastCalledWith(environment, "offline");
	});
});

describe("remote project entry", () => {
	it("restores only the full remote identity after validation and trust", async () => {
		const path = "/literal %2F [project] ";
		const other = { kind: "ssh", connectionId: "other", environmentId: "data" } as const;
		const rebound = { ...environment, environmentId: "new-data" } as const;
		const identities = [
			path,
			environmentEntityKey(environment, path),
			environmentEntityKey(other, path),
			environmentEntityKey(rebound, path),
			environmentEntityKey(environment, `${path}/child`),
		];
		for (const identity of identities) await hideProject(identity);
		await useRemoteConnectionStore.getState().beginProjectEntry().submit(path);
		expect(useProjectVisibilityStore.getState().hiddenProjects).toEqual(
			identities.filter((key) => key !== identities[1]),
		);
		expect(fixture.add).toHaveBeenCalledWith(identities[1]);
	});
	it.each(["validation", "trust"])(
		"does not restore an older addition after removal during %s",
		async (stage) => {
			let release!: (value: never) => void;
			let entered!: () => void;
			const waiting = new Promise<void>((resolve) => {
				entered = resolve;
			});
			const pending = new Promise<never>((resolve) => {
				release = resolve;
			});
			if (stage === "validation")
				fixture.validate.mockImplementation(() => {
					entered();
					return pending;
				});
			else
				fixture.trust.mockImplementation(() => {
					entered();
					return pending;
				});
			const opening = useRemoteConnectionStore.getState().beginProjectEntry().submit("/requested");
			await waiting;
			const cwd = environmentEntityKey(environment, "/literal %2F [project] ");
			await hideProject(cwd);
			release((stage === "validation" ? "/literal %2F [project] " : true) as never);
			await opening;
			expect(useProjectVisibilityStore.getState().hiddenProjects).toContain(cwd);
			if (stage === "validation") expect(fixture.trust).not.toHaveBeenCalled();
			expect(fixture.add).not.toHaveBeenCalled();
			expect(fixture.select).not.toHaveBeenCalled();
		},
	);
	it("keeps a hidden project on trust refusal or failed persistence", async () => {
		const cwd = environmentEntityKey(environment, "/literal %2F [project] ");
		await hideProject(cwd);
		fixture.trust.mockResolvedValueOnce(false);
		await useRemoteConnectionStore.getState().beginProjectEntry().submit("/requested");
		expect(useProjectVisibilityStore.getState().hiddenProjects).toContain(cwd);
		configureProjectVisibilityPersistence({
			save: async () => {
				throw new Error("save failed");
			},
			confirmed: () => [cwd],
		});
		await expect(
			useRemoteConnectionStore.getState().beginProjectEntry().submit("/requested"),
		).rejects.toThrow("save failed");
		expect(useProjectVisibilityStore.getState().hiddenProjects).toContain(cwd);
		expect(fixture.add).not.toHaveBeenCalled();
	});
	it("does not add or navigate to a project when trust is denied", async () => {
		fixture.trust.mockResolvedValue(false);
		await useRemoteConnectionStore.getState().beginProjectEntry().submit("/untrusted");
		expect(fixture.add).not.toHaveBeenCalled();
		expect(fixture.select).not.toHaveBeenCalled();
		expect(fixture.closeSettings).not.toHaveBeenCalled();
	});
	it("does not restore after the connected instance changes during trust", async () => {
		let release!: (trusted: boolean) => void;
		let entered!: () => void;
		const waiting = new Promise<void>((resolve) => {
			entered = resolve;
		});
		fixture.trust.mockImplementation(() => {
			entered();
			return new Promise<boolean>((resolve) => {
				release = resolve;
			});
		});
		const cwd = environmentEntityKey(environment, "/literal %2F [project] ");
		await hideProject(cwd);
		useRemoteConnectionStore.setState({
			status: { revision: 1, state: "connected", environment, instanceId: "old" },
		});
		const opening = useRemoteConnectionStore.getState().beginProjectEntry().submit("/requested");
		await waiting;
		useRemoteConnectionStore.setState({
			status: { revision: 2, state: "connected", environment, instanceId: "new" },
		});
		release(true);
		await opening;
		expect(useProjectVisibilityStore.getState().hiddenProjects).toContain(cwd);
		expect(fixture.add).not.toHaveBeenCalled();
	});
	it("does not open trust after the connection generation changes", async () => {
		let finish!: (path: string) => void;
		fixture.validate.mockReturnValue(
			new Promise<string>((resolve) => {
				finish = resolve;
			}),
		);
		useRemoteConnectionStore.setState({
			status: { revision: 1, state: "connected", environment, epoch: "run", generation: 1 },
		});
		const opening = useRemoteConnectionStore.getState().beginProjectEntry().submit("/old");
		useRemoteConnectionStore
			.getState()
			.accept({ revision: 2, state: "connected", environment, epoch: "run", generation: 2 });
		finish("/old");
		await opening;
		expect(fixture.trust).not.toHaveBeenCalled();
	});
	it("validates literal paths on the target before trust and binds the resulting project once", async () => {
		await useRemoteConnectionStore.getState().beginProjectEntry().submit("/literal %2F [project] ");
		expect(fixture.validate).toHaveBeenCalledWith({ path: "/literal %2F [project] " });
		expect(fixture.trust).toHaveBeenCalledWith({ cwd: "/literal %2F [project] " });
		const cwd = environmentEntityKey(environment, "/literal %2F [project] ");
		expect(fixture.select).toHaveBeenCalledWith(cwd);
		expect(fixture.draft).toHaveBeenCalledWith(cwd, environment);
		expect(fixture.closeSettings).toHaveBeenCalledWith(false);
		expect(fixture.target).toBeNull();
	});
	it("closing the entry while validation is in flight does not reopen trust or add a project", async () => {
		let finish!: (path: string) => void;
		fixture.validate.mockReturnValue(
			new Promise<string>((resolve) => {
				finish = resolve;
			}),
		);
		const entry = useRemoteConnectionStore.getState().beginProjectEntry();
		const opening = entry.submit("/old");
		entry.cancelValidation();
		finish("/old");
		await opening;
		expect(fixture.trust).not.toHaveBeenCalled();
		expect(fixture.add).not.toHaveBeenCalled();
	});
	it("keeps an accepted project restoration without taking focus after a newer navigation during save", async () => {
		const cwd = environmentEntityKey(environment, "/literal %2F [project] ");
		await hideProject(cwd);
		let acknowledge!: (value: { hiddenProjects: string[] }) => void;
		const saving = new Promise<{ hiddenProjects: string[] }>((resolve) => {
			acknowledge = resolve;
		});
		const save = vi.fn(() => saving);
		configureProjectVisibilityPersistence({ save, confirmed: () => [cwd] });
		const opening = useRemoteConnectionStore.getState().beginProjectEntry().submit("/requested");
		await vi.waitFor(() => expect(save).toHaveBeenCalled());
		claimActivation();
		acknowledge({ hiddenProjects: [] });
		await opening;
		expect(fixture.add).toHaveBeenCalledWith(cwd);
		expect(useProjectVisibilityStore.getState().hiddenProjects).not.toContain(cwd);
		expect(fixture.closeSettings).not.toHaveBeenCalled();
		expect(fixture.select).not.toHaveBeenCalled();
		expect(fixture.draft).not.toHaveBeenCalled();
	});
	it.each([
		["activation", claimActivation],
		["intent without activation", noteUserIntent],
	] as const)("releases foreground trust on %s and ignores its late restoration", async (_name, navigate) => {
		let finish!: (trusted: boolean) => void, entered!: () => void;
		const waiting = new Promise<void>((resolve) => {
			entered = resolve;
		});
		fixture.trust.mockImplementation(() => {
			entered();
			return new Promise<boolean>((resolve) => {
				finish = resolve;
			});
		});
		const opening = useRemoteConnectionStore.getState().beginProjectEntry().submit("/old");
		await waiting;
		expect(fixture.target).toBe(environmentEntityKey(environment, "/literal %2F [project] "));
		navigate();
		expect(fixture.target).toBeNull();
		finish(true);
		await opening;
		expect(fixture.add).not.toHaveBeenCalled();
		expect(fixture.select).not.toHaveBeenCalled();
		expect(fixture.draft).not.toHaveBeenCalled();
	});
});

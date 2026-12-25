import type { PiBackend } from "@percho/backend";
import type { LanObserverConfig, SessionCatalogPage } from "@percho/shared";
import { beforeEach, expect, it, vi } from "vitest";
import { initLanObserver } from "./lan";

const fixture = vi.hoisted(() => ({
	config: { enabled: true, port: 7331, token: "saved-token", remoteControl: true } as LanObserverConfig,
	attempts: 0,
}));
vi.mock("@percho/backend", async () => ({
	LanObserverServer: (await import("../../../backend/src/lan/server")).LanObserverServer,
	LanConfigService: class {
		load = async () => fixture.config;
		cached = () => fixture.config;
		save = async (patch: Partial<LanObserverConfig>) => {
			fixture.config = { ...fixture.config, ...patch };
		};
		onChanged = () => () => {};
	},
}));
vi.mock("node:http", async () => {
	const { EventEmitter } = await import("node:events");
	return {
		createServer: () => {
			fixture.attempts++;
			const server = new EventEmitter();
			return Object.assign(server, {
				listen: () => queueMicrotask(() => server.emit("listening")),
				address: () => ({ port: fixture.config.port }),
				close: (complete: () => void) => queueMicrotask(complete),
			});
		},
	};
});
vi.mock("./lan-navigation", () => ({ createLocalLanNavigation: () => undefined }));
vi.mock("./ui-state", () => ({ loadUiState: async () => ({}) }));
vi.mock("node:os", async (original) => ({
	...(await original<typeof import("node:os")>()),
	networkInterfaces: () => ({}),
}));

const page = { sessions: [], complete: true, revision: "1", errors: 0 } satisfies SessionCatalogPage;
const query = vi.fn<PiBackend["querySessionCatalog"]>();

function holdCatalog() {
	let resolve!: (page: SessionCatalogPage) => void;
	let reject!: (error: Error) => void;
	const promise = new Promise<SessionCatalogPage>((done, fail) => {
		resolve = done;
		reject = fail;
	});
	return { promise, resolve, reject };
}
const backend = {
	querySessionCatalog: query,
	getLoadedSessions: () => [],
	onEvent: () => () => {},
	onPermissionRequest: () => () => {},
	onPermissionResolved: () => () => {},
} as unknown as PiBackend;

beforeEach(() => {
	fixture.config = { enabled: true, port: 7331, token: "saved-token", remoteControl: true };
	fixture.attempts = 0;
	query.mockReset().mockResolvedValue(page);
});

it("provides a management handle during recovery, then shows failure and retries without rotating the saved token", async () => {
	const pending = holdCatalog();
	query.mockReturnValueOnce(pending.promise);
	const handle = initLanObserver(backend, "unused", "");
	const restore = handle.restore();
	try {
		await vi.waitFor(() => expect(query).toHaveBeenCalledOnce());
		expect(await handle.getStatus()).toMatchObject({
			requestedEnabled: true,
			enabled: false,
			phase: "starting",
		});
		pending.reject(new Error("catalog down"));
		await expect(restore).rejects.toThrow("catalog down");
		expect(await handle.getStatus()).toMatchObject({
			requestedEnabled: true,
			enabled: false,
			phase: "failed",
		});
		await handle.setEnabled(true);
		await vi.waitFor(async () =>
			expect(await handle.getStatus()).toMatchObject({ enabled: true, phase: "running" }),
		);
		expect(fixture.config).toMatchObject({ token: "saved-token", remoteControl: true });
		expect(fixture.attempts).toBe(1);

		await handle.setEnabled(false);
		expect(await handle.getStatus()).toMatchObject({
			requestedEnabled: false,
			enabled: false,
			phase: "stopped",
		});
		await handle.setEnabled(true);
		expect(fixture.config.token).not.toBe("saved-token");
	} finally {
		await handle.stop();
	}
});

it("can disable a pending automatic restore without permitting a late listener", async () => {
	const pending = holdCatalog();
	query.mockReturnValueOnce(pending.promise);
	const handle = initLanObserver(backend, "unused", "");
	const restore = handle.restore();
	try {
		await vi.waitFor(() => expect(query).toHaveBeenCalledOnce());
		expect(await handle.setEnabled(false)).toMatchObject({
			requestedEnabled: false,
			enabled: false,
			phase: "stopped",
		});
		await restore;
		pending.resolve(page);
		await Promise.resolve();
		await Promise.resolve();
		expect(fixture.attempts).toBe(0);
	} finally {
		await handle.stop();
	}
});

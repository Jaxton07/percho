import { EventEmitter } from "node:events";
import type { SessionMeta } from "@percho/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LanConfigService } from "../src/lan/config";
import { type LanObserverBackend, LanObserverServer } from "../src/lan/server";

const listener = vi.hoisted(() => ({ occupied: false, active: 0, attempts: 0 }));
vi.mock("node:http", () => ({
	createServer: () => {
		const server = new EventEmitter();
		let port: number | null = null;
		return Object.assign(server, {
			listen: (requested: number) => {
				listener.attempts++;
				queueMicrotask(() => {
					if (listener.occupied)
						server.emit("error", Object.assign(new Error("busy"), { code: "EADDRINUSE" }));
					else {
						port = requested;
						listener.active++;
						server.emit("listening");
					}
				});
			},
			address: () => (port === null ? null : { port }),
			close: (complete: () => void) => {
				if (port !== null) listener.active--;
				port = null;
				queueMicrotask(complete);
			},
		});
	},
}));

let service: LanObserverServer;
let subscriptions: number;
const page = { sessions: [] as SessionMeta[], complete: true, revision: "1", errors: 0 };
const query = vi.fn<LanObserverBackend["querySessionCatalog"]>();

beforeEach(() => {
	listener.occupied = false;
	listener.attempts = 0;
	subscriptions = 0;
	vi.useFakeTimers();
	query.mockReset().mockResolvedValue(page);
	const config = new LanConfigService("unused-config-path");
	const saved = { enabled: true, token: "fixture-token", port: 7331, remoteControl: true };
	vi.spyOn(config, "load").mockResolvedValue(saved);
	vi.spyOn(config, "cached").mockReturnValue(saved);
	const subscribe = () => {
		subscriptions++;
		return () => subscriptions--;
	};
	service = new LanObserverServer(
		{
			querySessionCatalog: query,
			getLoadedSessions: () => [],
			onEvent: subscribe,
			onPermissionRequest: subscribe,
			onPermissionResolved: subscribe,
		} as unknown as LanObserverBackend,
		config,
		{ pageHtml: "" },
	);
});

afterEach(async () => {
	await service.stop();
	vi.useRealTimers();
	expect(listener.active).toBe(0);
	expect(subscriptions).toBe(0);
});

it("keeps enable intent after port exhaustion, then concurrent retries share a single listener", async () => {
	listener.occupied = true;
	await expect(service.start()).rejects.toThrow("busy");
	expect(service.status()).toMatchObject({
		enabled: false,
		port: null,
		requestedEnabled: true,
		phase: "failed",
	});
	expect(listener.attempts).toBe(20);
	expect(listener.active).toBe(0);
	expect(subscriptions).toBe(0);
	expect(vi.getTimerCount()).toBe(0);
	listener.occupied = false;
	await Promise.all([service.start(), service.start()]);
	expect(service.status()).toMatchObject({
		enabled: true,
		port: 7331,
		phase: "running",
		remoteControl: true,
	});
	expect(listener.active).toBe(1);
	expect(subscriptions).toBe(3);
});

it("does not publish a listener on failure or revive a stopped startup with a late catalog result", async () => {
	query.mockRejectedValueOnce(new Error("catalog unavailable"));
	await expect(service.start()).rejects.toThrow("catalog unavailable");
	expect(service.status().phase).toBe("failed");
	expect(listener.attempts).toBe(0);
	expect(vi.getTimerCount()).toBe(0);

	const delayed = Promise.withResolvers<typeof page>();
	query.mockReturnValueOnce(delayed.promise);
	const start = service.start();
	await vi.advanceTimersByTimeAsync(0);
	expect(service.status()).toMatchObject({ enabled: false, phase: "starting" });
	await service.stop();
	await start;
	await service.start();
	delayed.resolve(page);
	await vi.advanceTimersByTimeAsync(0);
	expect(listener.attempts).toBe(1);
	expect(subscriptions).toBe(3);
});

it("retries a rejected periodic reconciliation without dropping the service or overlapping requests", async () => {
	await service.start();
	query.mockRejectedValueOnce(new Error("temporary"));
	await vi.advanceTimersByTimeAsync(60_000);
	expect(service.status().phase).toBe("running");
	const delayed = Promise.withResolvers<typeof page>();
	query.mockReturnValueOnce(delayed.promise);
	await vi.advanceTimersByTimeAsync(120_000);
	expect(query).toHaveBeenCalledTimes(3);
	delayed.resolve(page);
	await vi.advanceTimersByTimeAsync(60_000);
	expect(query).toHaveBeenCalledTimes(4);
	expect(listener.active).toBe(1);
	await service.stop();
	expect(vi.getTimerCount()).toBe(0);
});

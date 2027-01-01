import { EventEmitter } from "node:events";
import type { BrowserWindow } from "electron";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getWorkbenchWindow, registerWorkbenchWindow } from "../workbench-window";
import { forward, sendToRenderer } from "./send";

function workbench() {
	const window = Object.assign(new EventEmitter(), {
		isDestroyed: vi.fn(() => false),
		webContents: { send: vi.fn(), isDestroyed: vi.fn(() => false) },
	});
	registerWorkbenchWindow(window as unknown as BrowserWindow);
	return window;
}
afterEach(() => getWorkbenchWindow()?.emit("closed"));
describe("renderer event send leaf", () => {
	it("preserves the source of execution events and rejects remote native events", () => {
		const window = workbench();
		const remote = { kind: "ssh" as const, connectionId: "company", environmentId: "data" };
		const payload = {
			sessionId: "same-id",
			event: { type: "agent_end" as const, messages: [], willRetry: false },
		};
		sendToRenderer("pi:event", payload, remote);
		expect(window.webContents.send).toHaveBeenCalledExactlyOnceWith("pi:event", payload, remote);
		expect(() => sendToRenderer("app:quit-requested", { requestId: "quit" }, remote)).toThrow(
			"Desktop events",
		);
		expect(window.webContents.send).toHaveBeenCalledTimes(1);
	});
	it("adds desktop-only connection boundary metadata to a sourced event", () => {
		const window = workbench();
		const remote = { kind: "ssh" as const, connectionId: "company", environmentId: "data" };
		const boundary = { epoch: "run", generation: 2 };
		const payload = {
			sessionId: "same-id",
			event: { type: "agent_end" as const, messages: [], willRetry: false },
		};
		sendToRenderer("pi:event", payload, remote, boundary);
		expect(window.webContents.send).toHaveBeenCalledExactlyOnceWith("pi:event", payload, remote, boundary);
	});
	it("explicit source forward passes the same payload through the typed send leaf", () => {
		const window = workbench();
		const payload = { kind: "config" as const };
		let emit: (value: typeof payload) => void = () => {
			throw new Error("source not bound");
		};
		forward((handler) => {
			emit = handler;
		}, "uiPlugins:event");
		emit(payload);
		expect(window.webContents.send).toHaveBeenCalledWith("uiPlugins:event", payload);
		expect(window.webContents.send.mock.calls[0]?.[1]).toBe(payload);
	});
	it("does nothing without a live workbench and renderer", () => {
		expect(sendToRenderer("app:quit-requested", { requestId: null })).toBeUndefined();
		const window = workbench();
		window.webContents.isDestroyed.mockReturnValue(true);
		sendToRenderer("app:quit-requested", { requestId: null });
		window.webContents.isDestroyed.mockReturnValue(false);
		window.isDestroyed.mockReturnValue(true);
		sendToRenderer("app:quit-requested", { requestId: null });
		window.emit("closed");
		expect(window.webContents.send).not.toHaveBeenCalled();
	});
});

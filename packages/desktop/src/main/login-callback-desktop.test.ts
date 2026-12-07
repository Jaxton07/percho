import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { createServer, get } from "node:http";
import { APP_CHANNELS, IpcChannels, SUBSCRIPTION_TABLE } from "@percho/shared";
import { afterEach, expect, it, vi } from "vitest";

const native = vi.hoisted(() => ({ focus: vi.fn() }));
vi.mock("electron", () => ({ app: { getLocale: () => "en", focus: native.focus }, BrowserWindow: {} }));

class Window extends EventEmitter {
	destroyed = false;
	webContents = Object.assign(new EventEmitter(), {
		mainFrame: {},
		isDestroyed: () => this.destroyed,
		send: vi.fn(),
	});
	isDestroyed = () => this.destroyed;
	isMinimized = () => true;
	restore = vi.fn();
	show = vi.fn();
	focus = vi.fn();
}
async function setup() {
	const api = await import("./login-callback-desktop");
	const window = new Window();
	api.attachLoginCallbacks(window as never);
	const event = { sender: window.webContents, senderFrame: window.webContents.mainFrame } as never;
	const server = createServer();
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = (server.address() as { port: number }).port;
	await new Promise<void>((resolve) => server.close(() => resolve()));
	const redirect = `http://127.0.0.1:${port}/oauth/callback/${randomUUID()}`;
	const url = new URL("https://openrouter.ai/auth");
	url.search = new URLSearchParams({
		callback_url: redirect,
		code_challenge: "a".repeat(43),
		code_challenge_method: "S256",
	}).toString();
	return {
		api,
		window,
		event,
		request: { loginId: randomUUID(), providerId: "openrouter", url: url.href },
		callback: `${redirect}?code=private-code`,
		port,
	};
}
function visit(url: string) {
	return new Promise<number>((resolve, reject) => {
		get(url, { agent: false }, (response) => {
			response.resume();
			response.on("end", () => resolve(response.statusCode ?? 0));
		}).on("error", reject);
	});
}
afterEach(async () => {
	const api = await import("./login-callback-desktop");
	await api.shutdownLoginCallbacks();
	vi.resetModules();
	vi.clearAllMocks();
});

it("declares only desktop-scoped callback invoke and subscription contracts", () => {
	expect(APP_CHANNELS.startLoginCallback.scope).toBe("desktop");
	expect(APP_CHANNELS.cancelLoginCallback.scope).toBe("desktop");
	expect(SUBSCRIPTION_TABLE.onLoginCallback.scope).toBe("desktop");
	expect(() =>
		APP_CHANNELS.startLoginCallback.validate({
			loginId: "id",
			providerId: "openrouter",
			url: "https://openrouter.ai/auth",
		}),
	).not.toThrow();
	expect(() => APP_CHANNELS.startLoginCallback.validate({ loginId: "id" })).toThrow();
});

it("accepts only an attached window's top frame and sends/focuses only its initiating window", async () => {
	const { api, window, event, request, callback } = await setup();
	const other = new Window();
	api.attachLoginCallbacks(other as never);
	await expect(
		api.startLoginCallback(request, { sender: window.webContents, senderFrame: {} } as never),
	).rejects.toThrow("Invalid login callback source");
	await expect(
		api.startLoginCallback(request, { sender: new Window().webContents } as never),
	).rejects.toThrow("Invalid login callback source");
	expect(await api.startLoginCallback(request, event)).toEqual({ ready: true });
	await api.cancelLoginCallback({ loginId: request.loginId }, {
		sender: other.webContents,
		senderFrame: other.webContents.mainFrame,
	} as never);
	expect(await visit(callback)).toBe(200);
	expect(window.webContents.send).toHaveBeenCalledExactlyOnceWith(IpcChannels.LoginCallback, {
		loginId: request.loginId,
		url: callback,
	});
	expect(other.webContents.send).not.toHaveBeenCalled();
	expect(window.restore).toHaveBeenCalledOnce();
	expect(window.show).toHaveBeenCalledOnce();
	expect(window.focus).toHaveBeenCalledOnce();
	expect(other.focus).not.toHaveBeenCalled();
});

it.each(["destroyed", "render-process-gone", "navigation", "shutdown", "cancel"])(
	"releases pending callbacks on %s without delivery",
	async (reason) => {
		const { api, window, event, request, callback, port } = await setup();
		await api.startLoginCallback(request, event);
		if (reason === "navigation")
			window.webContents.emit("did-start-navigation", {}, "file:///app", false, true);
		else if (reason === "shutdown") await api.shutdownLoginCallbacks();
		else if (reason === "cancel") await api.cancelLoginCallback({ loginId: request.loginId }, event);
		else window.webContents.emit(reason);
		await expect(visit(callback)).rejects.toThrow();
		expect(window.webContents.send).not.toHaveBeenCalled();
		const probe = createServer();
		await new Promise<void>((resolve, reject) => {
			probe.once("error", reject);
			probe.listen(port, "127.0.0.1", resolve);
		});
		await new Promise<void>((resolve) => probe.close(() => resolve()));
	},
);

it("does not revive a receiver during shutdown or after document replacement", async () => {
	const { api, window, event, request } = await setup();
	const pending = api.startLoginCallback(request, event);
	window.webContents.emit("did-start-navigation", {}, "file:///app", false, true);
	expect(await pending).toEqual({ ready: false });
	await api.shutdownLoginCallbacks();
	expect(await api.startLoginCallback({ ...request, loginId: randomUUID() }, event)).toEqual({
		ready: false,
	});
});

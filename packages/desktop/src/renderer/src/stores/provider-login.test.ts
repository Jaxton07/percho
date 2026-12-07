import {
	type EnvironmentRef,
	LOCAL_ENVIRONMENT,
	type LoginEventPayload,
	type ProviderInfo,
} from "@percho/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStore } from "zustand/vanilla";

const fixture = vi.hoisted(() => ({
	local: {
		startProviderLogin: vi.fn(),
		onProviderLoginEvent: vi.fn(),
		respondProviderLogin: vi.fn(),
		cancelProviderLogin: vi.fn(),
	},
	remote: {
		startProviderLogin: vi.fn(),
		onProviderLoginEvent: vi.fn(),
		respondProviderLogin: vi.fn(),
		cancelProviderLogin: vi.fn(),
	},
	startLoginCallback: vi.fn(),
	onLoginCallback: vi.fn(),
	cancelLoginCallback: vi.fn(),
	openExternal: vi.fn(),
	refreshLocal: vi.fn(),
	refreshRemote: vi.fn(),
}));
const remoteState = createStore<{
	status: { state: string; environment?: EnvironmentRef; generation?: number };
}>(() => ({ status: { state: "disconnected" } }));
vi.mock("../api", () => ({ getPi: () => fixture }));
vi.mock("../environment-api", () => ({
	getExecutionApi: (env: EnvironmentRef) => (env.kind === "ssh" ? fixture.remote : fixture.local),
}));
vi.mock("../i18n", () => ({
	translate: (_: string, key: string) => key,
	useI18nStore: { getState: () => ({ language: "en" }) },
}));
vi.mock("./settings", () => ({
	getSettingsStore: (env: EnvironmentRef) => ({
		getState: () => ({
			refreshAfterMutation: env.kind === "ssh" ? fixture.refreshRemote : fixture.refreshLocal,
		}),
	}),
}));
vi.mock("./remote-connection", () => ({ useRemoteConnectionStore: remoteState }));

const { useProviderLoginStore: store } = await import("./provider-login");
const remote: EnvironmentRef = { kind: "ssh", connectionId: "server", environmentId: "env" };
const provider = { id: "codex", name: "Codex", oauth: {}, models: [] } as unknown as ProviderInfo;
let emit: (event: LoginEventPayload) => void;
let callback: (payload: { loginId: string; url: string }) => void;
let off: ReturnType<typeof vi.fn>;
let offCallback: ReturnType<typeof vi.fn>;
const id = () => store.getState().login?.loginId ?? "missing";
const auth = () =>
	emit({ loginId: id(), kind: "event", event: { type: "auth_url", url: "https://auth.example/authorize" } });
const prompt = (type = "manual_code", promptId = "code") =>
	emit({ loginId: id(), kind: "prompt", promptId, prompt: { type, message: "Paste" } } as LoginEventPayload);
const result = (value: { ok: boolean; error?: string; cancelled?: boolean }) =>
	emit({ loginId: id(), kind: "result", result: value });
function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}
const flush = async () => {
	await Promise.resolve();
	await Promise.resolve();
};

beforeEach(() => {
	vi.clearAllMocks();
	store.getState().dismissLogin();
	remoteState.setState({ status: { state: "connected", environment: remote, generation: 1 } });
	off = vi.fn();
	offCallback = vi.fn();
	for (const api of [fixture.local, fixture.remote]) {
		api.onProviderLoginEvent.mockImplementation((cb) => {
			emit = cb;
			return off;
		});
		api.startProviderLogin.mockResolvedValue(undefined);
		api.respondProviderLogin.mockResolvedValue(undefined);
		api.cancelProviderLogin.mockResolvedValue(undefined);
	}
	fixture.onLoginCallback.mockImplementation((cb) => {
		callback = cb;
		return offCallback;
	});
	fixture.startLoginCallback.mockResolvedValue({ ready: true });
	fixture.cancelLoginCallback.mockResolvedValue(undefined);
	fixture.openExternal.mockResolvedValue(undefined);
});
afterEach(() => store.getState().dismissLogin());

describe("provider login bound environment and event completion", () => {
	it.each([LOCAL_ENVIRONMENT, remote])(
		"starts and subscribes only in $kind, remaining active after acceptance",
		async (environment) => {
			await store.getState().startProviderLogin(provider, environment);
			const api = environment.kind === "ssh" ? fixture.remote : fixture.local;
			const other = environment.kind === "ssh" ? fixture.local : fixture.remote;
			expect(api.startProviderLogin).toHaveBeenCalledWith({ loginId: id(), providerId: "codex" });
			expect(api.onProviderLoginEvent.mock.invocationCallOrder[0]).toBeLessThan(
				api.startProviderLogin.mock.invocationCallOrder[0] ?? 0,
			);
			expect(other.startProviderLogin).not.toHaveBeenCalled();
			expect(store.getState().login?.providerName).toBe("Codex");
			expect(off).not.toHaveBeenCalled();
			result({ ok: true });
			expect(store.getState().login).toBeNull();
			expect(environment.kind === "ssh" ? fixture.refreshRemote : fixture.refreshLocal).toHaveBeenCalledWith(
				"provider",
			);
			expect(
				environment.kind === "ssh" ? fixture.refreshLocal : fixture.refreshRemote,
			).not.toHaveBeenCalled();
			expect(off).toHaveBeenCalledOnce();
		},
	);
	it.each([LOCAL_ENVIRONMENT, remote])(
		"failure retains reason, cancellation closes in $kind",
		async (env) => {
			await store.getState().startProviderLogin(provider, env);
			result({ ok: false, error: "denied" });
			expect(store.getState().login?.error).toBe("denied");
			store.getState().dismissLogin();
			await store.getState().startProviderLogin(provider, env);
			result({ ok: false, cancelled: true });
			expect(store.getState().login).toBeNull();
			expect(fixture.refreshLocal).not.toHaveBeenCalled();
			expect(fixture.refreshRemote).not.toHaveBeenCalled();
		},
	);
	it("an immediate start rejection keeps the failure and cancels owned resources", async () => {
		fixture.remote.startProviderLogin.mockRejectedValueOnce(Error("start rejected"));
		await store.getState().startProviderLogin(provider, remote);
		expect(store.getState().login?.error).toBe("start rejected");
		expect(fixture.remote.cancelProviderLogin).toHaveBeenCalledWith({ loginId: id() });
		expect(fixture.cancelLoginCallback).toHaveBeenCalledWith({ loginId: id() });
		expect(off).toHaveBeenCalledOnce();
	});
	it("old flow messages cannot close or answer a newly started login", async () => {
		await store.getState().startProviderLogin(provider, remote);
		auth();
		await flush();
		const oldId = id(),
			oldEvent = emit,
			oldCallback = callback;
		store.getState().cancelProviderLogin();
		await store.getState().startProviderLogin(provider, LOCAL_ENVIRONMENT);
		const newId = id();
		prompt();
		oldEvent({ loginId: oldId, kind: "result", result: { ok: true } });
		oldCallback({ loginId: oldId, url: "http://localhost/callback?code=old" });
		expect(id()).toBe(newId);
		expect(fixture.local.respondProviderLogin).not.toHaveBeenCalled();
		expect(fixture.refreshRemote).not.toHaveBeenCalled();
	});
	it("a replaced remote connection invalidates the original login even if connected", async () => {
		await store.getState().startProviderLogin(provider, remote);
		remoteState.setState({ status: { state: "connected", environment: remote, generation: 2 } });
		expect(store.getState().login?.error).toBe("remote.authDisconnected");
	});
	it("disconnect immediately fails and ignores late result and callback", async () => {
		await store.getState().startProviderLogin(provider, remote);
		auth();
		await flush();
		const loginId = id();
		remoteState.setState({ status: { state: "disconnected" } });
		expect(store.getState().login?.error).toBe("remote.authDisconnected");
		expect(fixture.cancelLoginCallback).toHaveBeenCalledWith({ loginId });
		result({ ok: true });
		callback({ loginId, url: "http://localhost/callback?code=secret" });
		expect(store.getState().login?.error).toBe("remote.authDisconnected");
		expect(fixture.refreshRemote).not.toHaveBeenCalled();
		expect(fixture.remote.respondProviderLogin).not.toHaveBeenCalled();
	});
});

describe("Radius remote login method boundary", () => {
	it.each([
		{ environment: remote, providerId: "radius", custom: false, expected: ["device-code"] },
		{
			environment: LOCAL_ENVIRONMENT,
			providerId: "radius",
			custom: false,
			expected: ["browser", "device-code"],
		},
		{ environment: remote, providerId: "codex", custom: false, expected: ["browser", "device-code"] },
		{ environment: remote, providerId: "radius", custom: true, expected: ["browser", "device-code"] },
	])(
		"only built-in SSH Radius restricts the SDK method select: $providerId/$environment.kind/$custom",
		async ({ environment, providerId, custom, expected }) => {
			await store.getState().startProviderLogin({ ...provider, id: providerId, custom }, environment);
			emit({
				loginId: id(),
				kind: "prompt",
				promptId: "method",
				prompt: {
					type: "select",
					message: "Login method",
					options: [
						{ id: "browser", label: "Browser" },
						{ id: "device-code", label: "Device code" },
					],
				},
			});
			const pending = store.getState().login?.pendingPrompt?.prompt;
			expect(pending?.type === "select" && pending.options.map((option) => option.id)).toEqual(expected);
			store.getState().respondLoginPrompt("device-code");
			await flush();
			expect(
				environment.kind === "ssh" ? fixture.remote.respondProviderLogin : fixture.local.respondProviderLogin,
			).toHaveBeenCalledWith({ loginId: id(), promptId: "method", value: "device-code" });
		},
	);
	it("other Radius selections retain their options", async () => {
		await store.getState().startProviderLogin({ ...provider, id: "radius", custom: false }, remote);
		const value = {
			type: "select" as const,
			message: "Other selection",
			options: [
				{ id: "a", label: "A" },
				{ id: "b", label: "B" },
			],
		};
		emit({ loginId: id(), kind: "prompt", promptId: "other", prompt: value });
		expect(store.getState().login?.pendingPrompt?.prompt).toEqual(value);
	});
});

describe("remote browser callback orchestration", () => {
	it.each(["prompt-first", "callback-first"])(
		"callback errors cancel instead of being pasted, retaining only bounded copy: %s",
		async (order) => {
			await store.getState().startProviderLogin(provider, remote);
			auth();
			await flush();
			if (order === "prompt-first") prompt();
			const loginId = id();
			callback({
				loginId,
				url: "http://localhost/callback?error=access_denied&error_description=private-account-details&code=secret-code&state=secret-state",
			});
			if (order === "callback-first") prompt();
			expect(fixture.remote.respondProviderLogin).not.toHaveBeenCalled();
			expect(fixture.remote.cancelProviderLogin).toHaveBeenCalledExactlyOnceWith({ loginId });
			expect(fixture.cancelLoginCallback).toHaveBeenCalledWith({ loginId });
			expect(store.getState().login?.error).toBe("settings.login.authorizationNotGranted");
			expect(JSON.stringify(store.getState().login)).not.toMatch(
				/access_denied|private-account-details|secret-code|secret-state/,
			);
			result({ ok: false, cancelled: true });
			expect(store.getState().login?.error).toBe("settings.login.authorizationNotGranted");
			expect(offCallback).toHaveBeenCalledOnce();
		},
	);
	it("subscribes before start, waits for ready before opening, deduplicates auth events", async () => {
		const ready = deferred<{ ready: boolean }>();
		fixture.startLoginCallback.mockReturnValueOnce(ready.promise);
		await store.getState().startProviderLogin(provider, remote);
		auth();
		auth();
		expect(fixture.onLoginCallback.mock.invocationCallOrder[0]).toBeLessThan(
			fixture.startLoginCallback.mock.invocationCallOrder[0] ?? 0,
		);
		expect(fixture.openExternal).not.toHaveBeenCalled();
		ready.resolve({ ready: true });
		await flush();
		expect(fixture.openExternal).toHaveBeenCalledOnce();
		expect(fixture.startLoginCallback).toHaveBeenCalledExactlyOnceWith({
			loginId: id(),
			providerId: provider.id,
			url: "https://auth.example/authorize",
		});
	});
	it.each(["prompt-first", "callback-first"])(
		"forwards only same-flow manual_code once: %s",
		async (order) => {
			await store.getState().startProviderLogin(provider, remote);
			auth();
			await flush();
			callback({ loginId: "other", url: "wrong" });
			if (order === "prompt-first") prompt();
			callback({ loginId: id(), url: "http://localhost/callback?code=secret" });
			if (order === "callback-first") {
				prompt("text");
				expect(fixture.remote.respondProviderLogin).not.toHaveBeenCalled();
				prompt();
			}
			await flush();
			expect(fixture.remote.respondProviderLogin).toHaveBeenCalledExactlyOnceWith({
				loginId: id(),
				promptId: "code",
				value: "http://localhost/callback?code=secret",
			});
			callback({ loginId: id(), url: "duplicate" });
			prompt();
			expect(fixture.remote.respondProviderLogin).toHaveBeenCalledOnce();
			expect(fixture.local.respondProviderLogin).not.toHaveBeenCalled();
		},
	);
	it("ready:false exposes fallback and manual responses remain available", async () => {
		fixture.startLoginCallback.mockResolvedValueOnce({ ready: false });
		await store.getState().startProviderLogin(provider, remote);
		auth();
		await flush();
		prompt();
		expect(store.getState().login?.callbackUnavailable).toBe(true);
		expect(fixture.openExternal).not.toHaveBeenCalled();
		store.getState().respondLoginPrompt("pasted");
		await flush();
		expect(fixture.remote.respondProviderLogin).toHaveBeenCalledWith({
			loginId: id(),
			promptId: "code",
			value: "pasted",
		});
	});
	it("cancel stops the original environment and receiver; late readiness cannot open browser", async () => {
		const ready = deferred<{ ready: boolean }>();
		fixture.startLoginCallback.mockReturnValueOnce(ready.promise);
		await store.getState().startProviderLogin(provider, remote);
		auth();
		const loginId = id();
		store.getState().cancelProviderLogin();
		expect(fixture.remote.cancelProviderLogin).toHaveBeenCalledWith({ loginId });
		expect(fixture.cancelLoginCallback).toHaveBeenCalledWith({ loginId });
		expect(offCallback).toHaveBeenCalledOnce();
		ready.resolve({ ready: true });
		await flush();
		expect(fixture.openExternal).not.toHaveBeenCalled();
		expect(store.getState().login).toBeNull();
	});
	it("browser opening failure cancels the remote login and receiver", async () => {
		fixture.openExternal.mockRejectedValueOnce(Error("browser unavailable"));
		await store.getState().startProviderLogin(provider, remote);
		auth();
		await flush();
		expect(store.getState().login?.error).toBe("browser unavailable");
		expect(fixture.remote.cancelProviderLogin).toHaveBeenCalledWith({ loginId: id() });
		expect(fixture.cancelLoginCallback).toHaveBeenCalledWith({ loginId: id() });
		expect(off).toHaveBeenCalledOnce();
	});
	it("prompt response failure cancels the remote login and receiver", async () => {
		fixture.remote.respondProviderLogin.mockRejectedValueOnce(Error("response rejected"));
		await store.getState().startProviderLogin(provider, remote);
		prompt();
		store.getState().respondLoginPrompt("manual");
		await flush();
		expect(store.getState().login?.error).toBe("response rejected");
		expect(fixture.remote.cancelProviderLogin).toHaveBeenCalledWith({ loginId: id() });
		expect(fixture.cancelLoginCallback).toHaveBeenCalledWith({ loginId: id() });
	});
	it("a response acknowledgement cannot clear the next prompt", async () => {
		const response = deferred<void>();
		fixture.remote.respondProviderLogin.mockReturnValueOnce(response.promise);
		await store.getState().startProviderLogin(provider, remote);
		prompt("text", "first");
		store.getState().respondLoginPrompt("first answer");
		prompt("manual_code", "second");
		response.resolve();
		await flush();
		store.getState().respondLoginPrompt("second answer");
		await flush();
		expect(fixture.remote.respondProviderLogin).toHaveBeenLastCalledWith({
			loginId: id(),
			promptId: "second",
			value: "second answer",
		});
	});
	it("a cancelled manual prompt drops an in-flight auto response failure", async () => {
		let reject!: (error: Error) => void;
		fixture.remote.respondProviderLogin.mockReturnValueOnce(
			new Promise<void>((_, fail) => {
				reject = fail;
			}),
		);
		await store.getState().startProviderLogin(provider, remote);
		auth();
		await flush();
		prompt();
		callback({ loginId: id(), url: "http://localhost/callback?code=secret" });
		emit({ loginId: id(), kind: "prompt-cancel", promptId: "code" });
		reject(Error("not pending"));
		await flush();
		expect(store.getState().login?.error).toBeUndefined();
		expect(fixture.remote.cancelProviderLogin).not.toHaveBeenCalled();
	});
	it("local auth never binds a desktop callback", async () => {
		await store.getState().startProviderLogin(provider);
		auth();
		await flush();
		expect(fixture.openExternal).toHaveBeenCalledOnce();
		expect(fixture.startLoginCallback).not.toHaveBeenCalled();
		expect(fixture.onLoginCallback).not.toHaveBeenCalled();
	});
});

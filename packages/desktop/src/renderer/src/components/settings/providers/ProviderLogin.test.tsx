// @vitest-environment happy-dom
import {
	type EnvironmentRef,
	LOCAL_ENVIRONMENT,
	type LoginEventPayload,
	type ProviderInfo,
} from "@percho/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createStore } from "zustand/vanilla";
import { EnvironmentContext } from "../../../environment-context";

const fixture = vi.hoisted(() => {
	const api = () => ({
		startProviderLogin: vi.fn(),
		onProviderLoginEvent: vi.fn(),
		respondProviderLogin: vi.fn(),
		cancelProviderLogin: vi.fn(),
	});
	return {
		local: api(),
		remote: api(),
		onLoginCallback: vi.fn(),
		startLoginCallback: vi.fn(),
		cancelLoginCallback: vi.fn(),
		openExternal: vi.fn(),
		refreshLocal: vi.fn(),
		refreshRemote: vi.fn(),
	};
});
const remote: EnvironmentRef = { kind: "ssh", connectionId: "server", environmentId: "env" };
const connection = createStore(() => ({
	status: { revision: 1, generation: 1, state: "connected", environment: remote },
}));
vi.mock("../../../api", () => ({ getPi: () => fixture }));
vi.mock("../../../environment-api", () => ({
	getExecutionApi: (env: EnvironmentRef) => (env.kind === "ssh" ? fixture.remote : fixture.local),
}));
vi.mock("../../../stores/remote-connection", () => ({ useRemoteConnectionStore: connection }));
vi.mock("../../../stores/settings", () => ({
	getSettingsStore: (env: EnvironmentRef) => ({
		getState: () => ({
			refreshAfterMutation: env.kind === "ssh" ? fixture.refreshRemote : fixture.refreshLocal,
		}),
	}),
	useSettingsStore: (select: (state: unknown) => unknown) => select({ testResults: {}, modelPrefs: null }),
}));
vi.mock("../../../i18n", () => ({
	useT: () => (key: string, params?: { name?: string }) => (params?.name ? `${key} ${params.name}` : key),
	translate: (_: string, key: string) => key,
	useI18nStore: { getState: () => ({ language: "en" }) },
}));
const { ProviderRow } = await import("./ProviderRow");
const { LoginDialog } = await import("./LoginDialog");
const { useProviderLoginStore: store } = await import("../../../stores/provider-login");
const provider: ProviderInfo = {
	id: "codex",
	name: "Remote Codex",
	custom: false,
	configured: false,
	models: [],
	oauth: { loginLabel: "Login" },
};
let root: Root;
let host: HTMLDivElement;
let emit: (payload: LoginEventPayload) => void;
let callback: (payload: { loginId: string; url: string }) => void;
const id = () => store.getState().login?.loginId ?? "missing";
const auth = () =>
	emit({
		loginId: id(),
		kind: "event",
		event: { type: "auth_url", url: "https://auth.example/long?state=full" },
	});
function button(label: string) {
	const found = [...document.querySelectorAll("button")].find(
		(button) => button.textContent === label || button.getAttribute("aria-label") === label,
	);
	if (!found) throw Error(`Missing button ${label}`);
	return found;
}
async function mount(environment = remote, value = provider) {
	await act(async () =>
		root.render(
			<EnvironmentContext.Provider value={environment}>
				<ul>
					<ProviderRow provider={value} />
				</ul>
				<LoginDialog />
			</EnvironmentContext.Provider>,
		),
	);
}

beforeEach(() => {
	vi.clearAllMocks();
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.stubGlobal("pi", fixture);
	fixture.onLoginCallback.mockImplementation((cb) => {
		callback = cb;
		return vi.fn();
	});
	fixture.startLoginCallback.mockResolvedValue({ ready: true });
	fixture.cancelLoginCallback.mockResolvedValue(undefined);
	fixture.openExternal.mockResolvedValue(undefined);
	for (const api of [fixture.remote, fixture.local]) {
		api.startProviderLogin.mockResolvedValue(undefined);
		api.cancelProviderLogin.mockResolvedValue(undefined);
		api.respondProviderLogin.mockResolvedValue(undefined);
		api.onProviderLoginEvent.mockImplementation((cb) => {
			emit = cb;
			return vi.fn();
		});
	}
	connection.setState({ status: { revision: 1, generation: 1, state: "connected", environment: remote } });
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});
afterEach(() => {
	act(() => root.unmount());
	host.remove();
	store.getState().dismissLogin();
	vi.unstubAllGlobals();
});

it("remote card is enabled, owns the title and calls only remote; callback completes manual_code", async () => {
	await mount();
	expect(button("Login").disabled).toBe(false);
	await act(async () => button("Login").click());
	expect(document.querySelector("[role=dialog]")?.textContent).toContain("Remote Codex");
	expect(fixture.remote.startProviderLogin).toHaveBeenCalledOnce();
	expect(fixture.local.startProviderLogin).not.toHaveBeenCalled();
	await act(async () => {
		auth();
	});
	await act(async () => {
		emit({
			loginId: id(),
			kind: "prompt",
			promptId: "paste",
			prompt: { type: "manual_code", message: "Paste callback" },
		});
	});
	await act(async () => callback({ loginId: id(), url: "http://localhost/callback?code=one-time" }));
	expect(fixture.remote.respondProviderLogin).toHaveBeenCalledWith({
		loginId: id(),
		promptId: "paste",
		value: "http://localhost/callback?code=one-time",
	});
	await act(async () => emit({ loginId: id(), kind: "result", result: { ok: true } }));
	expect(document.querySelector("[role=dialog]")).toBeNull();
	expect(fixture.refreshRemote).toHaveBeenCalledWith("provider");
	expect(fixture.refreshLocal).not.toHaveBeenCalled();
});

it.each([remote, LOCAL_ENVIRONMENT])(
	"Radius method choice only hides unsupported browser login in $kind",
	async (environment) => {
		await mount(environment, { ...provider, id: "radius", name: "Radius" });
		await act(async () => button("Login").click());
		await act(async () =>
			emit({
				loginId: id(),
				kind: "prompt",
				promptId: "method",
				prompt: {
					type: "select",
					message: "Login method",
					options: [
						{ id: "browser", label: "Browser login" },
						{ id: "device-code", label: "Device login" },
					],
				},
			}),
		);
		const dialog = document.querySelector("[role=dialog]");
		expect(dialog?.textContent?.includes("Browser login")).toBe(environment.kind === "local");
		await act(async () => button("Device login").click());
		expect(
			environment.kind === "ssh" ? fixture.remote.respondProviderLogin : fixture.local.respondProviderLogin,
		).toHaveBeenCalledWith({ loginId: id(), promptId: "method", value: "device-code" });
	},
);

it("OAuth rejection shows a bounded failure without exposing callback secrets", async () => {
	await mount();
	await act(async () => button("Login").click());
	await act(async () => {
		auth();
	});
	await act(async () =>
		callback({
			loginId: id(),
			url: "http://localhost/callback?error=access_denied&error_description=private-account&code=secret-code",
		}),
	);
	const dialog = document.querySelector("[role=dialog]");
	expect(dialog?.textContent).toContain("settings.login.failed");
	expect(dialog?.textContent).not.toMatch(/access_denied|private-account|secret-code|http:\/\/localhost/);
	expect(fixture.remote.respondProviderLogin).not.toHaveBeenCalled();
	expect(fixture.remote.cancelProviderLogin).toHaveBeenCalledWith({ loginId: id() });
});

it("unavailable receiver shows fallback without auto-opening; explicit opening and manual paste still work", async () => {
	fixture.startLoginCallback.mockResolvedValueOnce({ ready: false });
	await mount();
	await act(async () => button("Login").click());
	await act(async () => {
		auth();
	});
	await act(async () =>
		emit({
			loginId: id(),
			kind: "prompt",
			promptId: "paste",
			prompt: { type: "manual_code", message: "Paste callback" },
		}),
	);
	expect(document.querySelector("[role=dialog]")?.textContent).toContain(
		"settings.login.callbackUnavailable",
	);
	expect(fixture.openExternal).not.toHaveBeenCalled();
	await act(async () => button("https://auth.example/long?state=full").click());
	expect(fixture.openExternal).toHaveBeenCalledWith({ url: "https://auth.example/long?state=full" });
	const input = document.querySelector("input");
	if (!input) throw Error("Missing manual input");
	await act(async () => {
		Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
			input,
			"http://localhost/callback?code=pasted",
		);
		input.dispatchEvent(new Event("input", { bubbles: true }));
	});
	await act(async () => button("settings.login.submit").click());
	expect(fixture.remote.respondProviderLogin).toHaveBeenCalledWith({
		loginId: id(),
		promptId: "paste",
		value: "http://localhost/callback?code=pasted",
	});
});

it("unmounting actual dialog cancels remote login and local callback listener", async () => {
	await mount();
	await act(async () => button("Login").click());
	await act(async () => {
		auth();
	});
	const loginId = id();
	await act(async () => root.render(null));
	expect(fixture.remote.cancelProviderLogin).toHaveBeenCalledWith({ loginId });
	expect(fixture.cancelLoginCallback).toHaveBeenCalledWith({ loginId });
	expect(store.getState().login).toBeNull();
});

it("disconnect changes the waiting dialog to a visible failure", async () => {
	await mount();
	await act(async () => button("Login").click());
	await act(async () =>
		connection.setState((state) => ({ status: { ...state.status, state: "disconnected" } })),
	);
	expect(document.querySelector("[role=dialog]")?.textContent).toContain("remote.authDisconnected");
	expect(fixture.cancelLoginCallback).toHaveBeenCalledWith({ loginId: id() });
});

it("device-code details are rendered and local login never starts a callback receiver", async () => {
	await mount(LOCAL_ENVIRONMENT);
	await act(async () => button("Login").click());
	await act(async () =>
		emit({
			loginId: id(),
			kind: "event",
			event: {
				type: "device_code",
				userCode: "ABCD-EFGH",
				verificationUri: "https://verify.example/full",
				expiresInSeconds: 600,
			},
		}),
	);
	expect(document.querySelector("[role=dialog]")?.textContent).toContain("ABCD-EFGH");
	expect(button("https://verify.example/full").textContent).toBe("https://verify.example/full");
	await act(async () => {
		auth();
	});
	expect(fixture.startLoginCallback).not.toHaveBeenCalled();
	expect(fixture.local.startProviderLogin).toHaveBeenCalledOnce();
});

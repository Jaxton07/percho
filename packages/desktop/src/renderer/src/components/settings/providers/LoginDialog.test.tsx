// @vitest-environment happy-dom
import type { LoginAuthEvent, LoginEventPayload, ProviderInfo } from "@percho/shared";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { translate, useI18nStore } from "../../../i18n";
import { useProviderLoginStore } from "../../../stores/provider-login";
import { LoginDialog } from "./LoginDialog";

const mock = vi.hoisted(() => ({
	onEvent: null as ((event: LoginEventPayload) => void) | null,
	openExternal: vi.fn().mockResolvedValue(undefined),
	writeText: vi.fn().mockResolvedValue(undefined),
	respond: vi.fn().mockResolvedValue(undefined),
	cancel: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../../environment-api", () => ({
	getExecutionApi: () => ({
		onProviderLoginEvent: (callback: (event: LoginEventPayload) => void) => {
			mock.onEvent = callback;
			return () => {};
		},
		startProviderLogin: vi.fn().mockResolvedValue(undefined),
		respondProviderLogin: mock.respond,
		cancelProviderLogin: mock.cancel,
	}),
}));
vi.mock("../../../stores/settings", () => ({
	useSettingsStore: { getState: () => ({ refreshAfterMutation: vi.fn() }) },
}));

const provider: ProviderInfo = {
	id: "openai-codex",
	name: "OpenAI Codex",
	custom: false,
	configured: false,
	oauth: { isSubscription: true },
	models: [],
};
let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;

beforeEach(async () => {
	vi.clearAllMocks();
	mock.cancel.mockResolvedValue(undefined);
	mock.respond.mockResolvedValue(undefined);
	mock.openExternal.mockResolvedValue(undefined);
	mock.writeText.mockResolvedValue(undefined);
	vi.useFakeTimers();
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.stubGlobal("pi", { openExternal: mock.openExternal });
	vi.spyOn(navigator.clipboard, "writeText").mockImplementation(mock.writeText);
	useI18nStore.setState({ language: "zh" });
	useProviderLoginStore.setState({ login: null });
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () => {
		root.render(<LoginDialog />);
		await useProviderLoginStore.getState().startProviderLogin(provider);
	});
});

afterEach(async () => {
	await act(() => root.unmount());
	host.remove();
	useProviderLoginStore.setState({ login: null });
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

async function pushEvent(event: LoginAuthEvent) {
	const loginId = useProviderLoginStore.getState().login?.loginId;
	if (!loginId || !mock.onEvent) throw new Error("Login has not started");
	await act(async () => mock.onEvent?.({ kind: "event", loginId, event }));
}
function copyButton(label: string): HTMLButtonElement {
	const button = document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
	if (!button) throw new Error(`Missing button: ${label}`);
	return button;
}

for (const language of ["zh", "en"] as const) {
	describe(`${language} login link copy`, () => {
		for (const kind of ["device", "browser"] as const) {
			it(`copies the complete ${kind} link and restores feedback after 1.8 seconds`, async () => {
				await act(async () => useI18nStore.setState({ language }));
				const url = `https://example.com/${kind}/authorize?state=${"long-state-".repeat(30)}&code=one-time`;
				await pushEvent(
					kind === "device"
						? { type: "device_code", verificationUri: url, userCode: "ABCD-EFGH", expiresInSeconds: 120 }
						: { type: "auth_url", url },
				);
				const copy = translate(language, "settings.login.copyLink");
				const copied = translate(language, "settings.login.linkCopied");
				const button = copyButton(copy);
				expect(button.parentElement?.querySelector('[role="tooltip"]')?.textContent).toBe(copy);
				await act(async () => button.click());
				expect(mock.writeText).toHaveBeenCalledWith(url);
				expect(copyButton(copied)).toBe(button);
				expect(button.parentElement?.textContent).toContain(copied);
				await act(async () => vi.advanceTimersByTime(1800));
				expect(copyButton(copy)).toBe(button);
				const link = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
					(value) => value.textContent === url,
				);
				await act(async () => link?.click());
				expect(mock.openExternal).toHaveBeenLastCalledWith({ url });
				if (kind === "device") {
					expect(document.body.textContent).toContain("ABCD-EFGH");
					expect(document.body.textContent).toContain(
						translate(language, "settings.login.deviceCodeExpires", { minutes: 2 }),
					);
					expect(document.querySelector(".select-all")?.textContent).toBe("ABCD-EFGH");
				}
			});
		}
	});
}

it("does not claim success if writing to the clipboard fails", async () => {
	mock.writeText.mockRejectedValueOnce(new Error("Clipboard unavailable"));
	await pushEvent({ type: "auth_url", url: "https://example.com/authorize" });
	await act(async () => copyButton(translate("zh", "settings.login.copyLink")).click());
	expect(
		document.querySelector(`button[aria-label="${translate("zh", "settings.login.linkCopied")}"]`),
	).toBeNull();
});

it("shows the callback fallback only when unavailable and keeps manual input usable", async () => {
	await pushEvent({ type: "auth_url", url: "https://example.com/authorize" });
	const hint = translate("zh", "settings.login.callbackUnavailable");
	expect(document.body.textContent).not.toContain(hint);
	const login = useProviderLoginStore.getState().login;
	if (!login) throw new Error("Missing login");
	await act(async () => {
		useProviderLoginStore.setState({
			login: {
				...login,
				callbackUnavailable: true,
				pendingPrompt: { promptId: "manual", prompt: { type: "manual_code", message: "Paste callback URL" } },
			},
		});
	});
	expect(document.body.textContent).toContain(hint);
	expect(document.body.textContent).not.toContain("已在浏览器中打开");
	await act(async () => useI18nStore.setState({ language: "en" }));
	expect(document.body.textContent).toContain(translate("en", "settings.login.callbackUnavailable"));
	expect(document.body.textContent).not.toContain("opened in your browser");
	await act(async () => useI18nStore.setState({ language: "zh" }));
	const input = document.querySelector<HTMLInputElement>("input");
	if (!input) throw new Error("Missing manual callback input");
	await act(async () => {
		const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
		setter?.call(input, "http://localhost:1455/callback?code=abc");
		input.dispatchEvent(new Event("input", { bubbles: true }));
	});
	await act(async () => {
		[...document.querySelectorAll<HTMLButtonElement>("button")]
			.find((button) => button.textContent === translate("zh", "settings.login.submit"))
			?.click();
	});
	expect(mock.respond).toHaveBeenCalledWith({
		loginId: login.loginId,
		promptId: "manual",
		value: "http://localhost:1455/callback?code=abc",
	});
});

it("provides remote subscription and disconnection copy in both languages", () => {
	for (const language of ["zh", "en"] as const) {
		expect(translate(language, "remote.authHint")).toMatch(
			language === "zh" ? /直接登录订阅/ : /sign in to subscriptions here/,
		);
		expect(translate(language, "remote.authDisconnected")).toBe(
			language === "zh" ? "与远端的连接已断开" : "The connection to the remote has been lost",
		);
	}
});

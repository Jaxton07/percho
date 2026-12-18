// @vitest-environment happy-dom
import { act, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { initAppQuit } from "../../stores/app-quit";
import { QuitConfirmDialog } from "./QuitConfirmDialog";

let listener: (payload: { requestId: string | null }) => void;
const pi = {
	platform: "win32",
	onQuitRequested: vi.fn((callback: typeof listener) => {
		listener = callback;
		return () => {};
	}),
	setQuitGuard: vi.fn(async () => {}),
	quitDialogShown: vi.fn(async () => {}),
	cancelQuit: vi.fn(async () => {}),
	confirmQuit: vi.fn(async () => {}),
};
afterEach(() => vi.unstubAllGlobals());

it("确认请求先订阅再接管，重复请求不重复回执，撤销和取消不影响新请求", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.stubGlobal("pi", pi);
	Object.assign(window, { pi });
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	await act(async () => {
		root.render(
			<StrictMode>
				<QuitConfirmDialog />
			</StrictMode>,
		);
		initAppQuit();
		initAppQuit();
	});
	expect(pi.onQuitRequested).toHaveBeenCalledTimes(1);
	expect(pi.onQuitRequested.mock.invocationCallOrder[0]).toBeLessThan(
		pi.setQuitGuard.mock.invocationCallOrder[0] ?? 0,
	);
	await act(async () => listener({ requestId: "first" }));
	expect(document.querySelector('[role="dialog"]')).not.toBeNull();
	expect(pi.quitDialogShown).toHaveBeenCalledExactlyOnceWith({ requestId: "first" });
	await act(async () => listener({ requestId: "first" }));
	expect(pi.quitDialogShown).toHaveBeenCalledTimes(1);
	await act(async () => listener({ requestId: null }));
	expect(document.querySelector('[role="dialog"]')).toBeNull();
	await act(async () => listener({ requestId: "second" }));
	const cancel = document.querySelector<HTMLButtonElement>('[role="dialog"] button');
	await act(async () => cancel?.click());
	expect(pi.cancelQuit).toHaveBeenCalledWith({ requestId: "second" });
	expect(document.querySelector('[role="dialog"]')).toBeNull();
	await act(async () => listener({ requestId: "third" }));
	pi.cancelQuit.mockImplementationOnce(async () => {
		listener({ requestId: "fourth" });
	});
	const thirdCancel = document.querySelector<HTMLButtonElement>('[role="dialog"] button');
	await act(async () => thirdCancel?.click());
	expect(pi.cancelQuit).toHaveBeenLastCalledWith({ requestId: "third" });
	expect(document.querySelector('[role="dialog"]')).not.toBeNull();
	const buttons = document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button');
	await act(async () => buttons[buttons.length - 1]?.click());
	expect(pi.confirmQuit).toHaveBeenCalledWith({ requestId: "fourth" });
	await act(async () => root.unmount());
	host.remove();
});

it.each(["darwin", "linux"])("%s 不注册退出守卫", async (platform) => {
	vi.resetModules();
	const otherPi = { ...pi, platform, onQuitRequested: vi.fn(), setQuitGuard: vi.fn() };
	Object.assign(window, { pi: otherPi });
	const { initAppQuit: init } = await import("../../stores/app-quit");
	init();
	expect(otherPi.onQuitRequested).not.toHaveBeenCalled();
	expect(otherPi.setQuitGuard).not.toHaveBeenCalled();
});

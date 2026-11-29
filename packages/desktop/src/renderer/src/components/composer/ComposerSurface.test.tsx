// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ComposerSendButton, ComposerSurface } from "./ComposerSurface";

it("keeps the send hint outside the composer and hides it when sending becomes unavailable", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const send = vi.fn();
	const render = (disabled: boolean) =>
		root.render(
			<ComposerSurface>
				<ComposerSendButton label="Send to #updates" disabled={disabled} onClick={send} />
			</ComposerSurface>,
		);
	await act(() => render(false));
	const button = host.querySelector("button")!;
	await act(() => button.focus());
	const hint = document.querySelector('[role="tooltip"]');
	expect(hint?.textContent).toBe("Send to #updates");
	expect(host.contains(hint)).toBe(false);
	await act(() => button.click());
	expect(send).toHaveBeenCalledTimes(1);
	await act(() => render(true));
	expect(document.querySelector('[role="tooltip"]')).toBeNull();
	await act(() => button.click());
	expect(send).toHaveBeenCalledTimes(1);
	await act(() => root.unmount());
	host.remove();
	vi.unstubAllGlobals();
});

// @vitest-environment happy-dom
import { LOCAL_ENVIRONMENT } from "@percho/shared";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("./use-channel-directory", () => ({
	useChannelDirectory: () => ({
		groups: [
			{
				environment: LOCAL_ENVIRONMENT,
				enabled: true,
				loaded: true,
				entries: [
					{
						databaseId: "directory-fixture",
						projectRoot: "/project",
						topic: "updates",
						subscriberCount: 2,
						archived: false,
						lastMessageAt: "2026-11-26T08:01:00.000Z",
					},
				],
			},
		],
		more: () => {},
	}),
}));

import { useChannelNavigation } from "../../stores/channel-navigation";
import { useUiPreferencesStore } from "../../stores/ui-preferences";
import { ChannelDirectory } from "./ChannelDirectory";

let unmount: (() => void) | undefined;
afterEach(async () => {
	await act(() => unmount?.());
	unmount = undefined;
	useChannelNavigation.setState({ sidebarMode: "sessions" });
	vi.unstubAllGlobals();
});
async function mount() {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	useChannelNavigation.setState({ sidebarMode: "channels" });
	useUiPreferencesStore.setState({ sidebarCollapsed: false });
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	unmount = () => {
		root.unmount();
		host.remove();
	};
	await act(() => root.render(<ChannelDirectory onAvailability={() => {}} />));
	return host;
}
it("exposes a readable last activity time alongside the channel name", async () => {
	const host = await mount();
	const time = host.querySelector("time");
	expect(time?.getAttribute("datetime")).toBe("2026-11-26T08:01:00.000Z");
	expect(time?.textContent?.trim()).not.toBe("");
	expect(host.textContent).toContain("updates");
});
it("closes the portalled filter when its sidebar panel becomes hidden", async () => {
	const host = await mount();
	const button = host.querySelector<HTMLButtonElement>('[aria-haspopup="listbox"]');
	if (!button) throw new Error("Missing channel filter");
	await act(() => button.click());
	expect(button.getAttribute("aria-expanded")).toBe("true");
	await act(() => useChannelNavigation.getState().setSidebarMode("sessions"));
	expect(button.getAttribute("aria-expanded")).toBe("false");
	expect(document.querySelector('[role="listbox"]')).toBeNull();
});

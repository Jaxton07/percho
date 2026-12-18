// @vitest-environment happy-dom
import { LOCAL_ENVIRONMENT } from "@percho/shared";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({ error: "", retry: vi.fn() }));
vi.mock("./use-channel-directory", () => ({
	useChannelDirectory: () => ({
		groups: [
			{
				environment: LOCAL_ENVIRONMENT,
				enabled: !fixture.error,
				error: fixture.error || undefined,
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
		retry: fixture.retry,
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
	fixture.error = "";
	fixture.retry.mockClear();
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
	expect(time?.hasAttribute("title")).toBe(false);
	expect(time?.querySelector(".sr-only")?.textContent).toBe(
		new Date("2026-11-26T08:01:00.000Z").toLocaleString(),
	);
	expect(time?.textContent?.trim()).not.toBe("");
	expect(host.textContent).toContain("updates");
});
it("hides the raw error until requested and retries its original group", async () => {
	fixture.error = "config failed";
	const host = await mount();
	expect(document.body.textContent).not.toContain("config failed");
	const indicator = host.querySelector<HTMLButtonElement>('button[aria-label*=" · "]');
	if (!indicator) throw new Error("Missing status indicator");
	await act(() => indicator.click());
	const retry = [...document.querySelectorAll("button")].find((element) =>
		/重新加载|Reload/i.test(element.textContent ?? ""),
	);
	if (!retry) throw new Error("Missing retry button");
	await act(() => retry.click());
	expect(fixture.retry).toHaveBeenCalledOnce();
	expect(fixture.retry.mock.calls[0]?.[0].environment).toEqual(LOCAL_ENVIRONMENT);
});
it("uses the shared right-facing chevron for the filter", async () => {
	const host = await mount();
	const button = host.querySelector('[aria-haspopup="listbox"]');
	expect(button?.querySelector("svg path")?.getAttribute("d")).toBe("m9 6 6 6-6 6");
	expect(button?.textContent).not.toContain("⌄");
});
it("keeps channel details outside the scroll area and closes them with the sidebar", async () => {
	const host = await mount();
	expect(host.querySelector('[role="tooltip"]')).toBeNull();
	const row = [...host.querySelectorAll("button")].find((button) => button.textContent?.includes("updates"));
	if (!row) throw new Error("Missing channel row");
	await act(() => row.focus());
	const tooltip = document.querySelector('[role="tooltip"]');
	expect(tooltip?.textContent).toContain("#updates");
	expect(tooltip?.textContent).toContain("/project");
	expect(host.contains(tooltip)).toBe(false);
	await act(() => useChannelNavigation.getState().setSidebarMode("sessions"));
	expect(document.querySelector('[role="tooltip"]')).toBeNull();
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

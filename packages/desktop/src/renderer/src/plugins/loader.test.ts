import type { UiPluginInfo, UiPluginsEventPayload } from "@percho/shared";
import { expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
	uiPluginsGetConfig: vi.fn(async () => ({ plugins: {}, assignments: {} })),
	uiPluginsList: vi.fn<() => Promise<UiPluginInfo[]>>(),
	uiPluginsReadCode: vi.fn(async (_args: { name: string }) => ({ error: "fixture" })),
	onUiPluginsEvent: vi.fn<(_callback: (event: UiPluginsEventPayload) => void) => void>(),
}));
vi.mock("../api", () => ({ getPi: () => api }));

import { initUiPlugins } from "./loader";

it("without a master switch, startup and reload read code only for enabled, trusted plugins", async () => {
	const active: UiPluginInfo = {
		name: "active",
		enabled: true,
		trusted: true,
		built: true,
		slots: {},
		contributions: [],
	};
	const disabled = { ...active, name: "disabled", enabled: false };
	const untrusted = { ...active, name: "untrusted", trusted: false };
	const invalid = { ...active, name: "invalid", invalidReason: "bad manifest" };
	api.uiPluginsList.mockResolvedValue([active, disabled, untrusted, invalid]);
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	try {
		await initUiPlugins();
		expect(api.uiPluginsReadCode.mock.calls).toEqual([[{ name: active.name }]]);
		const notify = api.onUiPluginsEvent.mock.calls[0]?.[0];
		expect(notify).toBeTypeOf("function");
		if (!notify) throw new Error("Missing plugin event subscription");
		api.uiPluginsList.mockResolvedValue([
			{ ...active, enabled: false },
			{ ...disabled, enabled: true },
		]);
		notify({ kind: "changed", name: active.name });
		notify({ kind: "config" });
		await vi.waitFor(() =>
			expect(api.uiPluginsReadCode.mock.calls).toEqual([[{ name: active.name }], [{ name: disabled.name }]]),
		);
	} finally {
		warn.mockRestore();
	}
});

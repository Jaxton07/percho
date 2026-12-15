// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { MemoryPanel } from "./MemoryPanel";

vi.stubGlobal("React", React);
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

it.each(["zh", "en"] as const)("requires consent before enabling local memory (%s)", async (language) => {
	useI18nStore.getState().setLanguage(language);
	const initial = { settings: { enabled: false }, directory: "/private/memory", git: false, tasks: [] };
	const pi = {
		onMemoryChanged: () => () => {},
		getMemory: async () => initial,
		memoryCommand: vi.fn(async () => ({ ...initial, settings: { enabled: true } })),
		forEnvironment: () => ({ listModels: async () => [] }),
	};
	vi.stubGlobal("pi", pi);
	const div = document.createElement("div");
	const root = createRoot(div);
	try {
		await act(async () => root.render(<MemoryPanel />));
		expect(div.textContent).toContain(language === "zh" ? "费用" : "cost");
		await act(async () => div.querySelector<HTMLElement>('[role="switch"]')?.click());
		expect(pi.memoryCommand).not.toHaveBeenCalled();
		const button = [...div.querySelectorAll("button")].find(
			(b) => b.textContent === (language === "zh" ? "确认开启" : "Enable memory"),
		);
		expect(button).toBeDefined();
		await act(async () => button?.click());
		expect(pi.memoryCommand).toHaveBeenCalledWith({ command: { action: "enable" } });
		expect(div.textContent).toContain(initial.directory);
	} finally {
		await act(async () => root.unmount());
	}
});

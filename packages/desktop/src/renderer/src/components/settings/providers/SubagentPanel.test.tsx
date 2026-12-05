// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
	getPackageInventory: vi.fn(async () => ({
		packages: [
			{ source: "npm:pi-subagents", scope: "user" },
			{ source: "npm:project-subagent", scope: "project" },
		],
	})),
	getWebSearch: vi.fn(async () => ({ baseUrl: "", hasKey: false })),
	setWebSearch: vi.fn(async () => {}),
}));
vi.mock("../../../environment-api", () => ({ getExecutionApi: () => api }));
vi.mock("../../../i18n", () => ({
	useT: () => (key: string, values?: { names?: string }) => `${key}${values?.names ?? ""}`,
}));

import { getCatalogStore } from "../../../stores/catalog";
import { SubagentPanel } from "./SubagentPanel";

afterEach(() => {
	vi.unstubAllGlobals();
	getCatalogStore().setState({ selectedProjectPath: null, inventory: null });
});

it("reads user installation hints without changing the extension page's selected project", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const catalog = getCatalogStore();
	catalog.setState({ selectedProjectPath: "/selected-project", inventory: null });
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	try {
		await act(async () => root.render(<SubagentPanel />));
		expect(api.getPackageInventory).toHaveBeenCalledExactlyOnceWith({});
		expect(host.textContent).toContain("pi-subagents");
		expect(host.textContent).not.toContain("project-subagent");
		expect(catalog.getState().selectedProjectPath).toBe("/selected-project");
	} finally {
		await act(() => root.unmount());
		host.remove();
	}
});

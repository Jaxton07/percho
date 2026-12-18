// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { SidebarHeader } from "./SidebarHeader";

vi.mock("../../i18n", () => ({ useT: () => (key: string) => key }));
it("keeps the new session entry but no permanent search field", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const host = document.createElement("div");
	const root = createRoot(host);
	try {
		await act(async () => root.render(<SidebarHeader />));
		expect(host.querySelector("input")).toBeNull();
		expect(host.querySelector("button")?.className).toContain("h-[34px]");
		expect(host.firstElementChild?.className).not.toMatch(/\bpb-/);
		expect(host.textContent).toContain("sidebar.newSession");
	} finally {
		await act(async () => root.unmount());
		vi.unstubAllGlobals();
	}
});

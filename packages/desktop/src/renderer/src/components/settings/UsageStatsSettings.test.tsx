// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
	get: vi.fn(async () => true),
	set: vi.fn(async (_args: { enabled: boolean }) => {}),
}));
vi.mock("../../api", () => ({
	getPi: () => ({ getUsageStatsEnabled: fixture.get, setUsageStatsEnabled: fixture.set }),
}));

import { useI18nStore } from "../../i18n";
import { UsageStatsSettings } from "./UsageStatsSettings";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

const container = document.createElement("div");
document.body.append(container);
let root = createRoot(container);
afterEach(async () => {
	await act(async () => root.unmount());
	root = createRoot(container);
	vi.clearAllMocks();
});
const toggle = () => container.querySelector<HTMLButtonElement>('[role="switch"]');

it("默认打开，关闭后保存；中英文标题一致", async () => {
	useI18nStore.setState({ language: "zh" });
	await act(async () => root.render(<UsageStatsSettings />));
	expect(container.textContent).toContain("发送匿名使用统计");
	expect(toggle()?.getAttribute("aria-checked")).toBe("true");
	await act(async () => toggle()?.click());
	expect(fixture.set).toHaveBeenCalledWith({ enabled: false });
	expect(toggle()?.getAttribute("aria-checked")).toBe("false");
	await act(async () => useI18nStore.setState({ language: "en" }));
	expect(container.textContent).toContain("Send anonymous usage statistics");
});

it("保存失败时恢复原状态", async () => {
	fixture.set.mockRejectedValueOnce(new Error("disk full"));
	await act(async () => root.render(<UsageStatsSettings />));
	await act(async () => toggle()?.click());
	expect(toggle()?.getAttribute("aria-checked")).toBe("true");
});

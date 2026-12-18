// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { SubagentRunCard } from "./SubagentRunCard";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
vi.hoisted(() => vi.stubGlobal("localStorage", { getItem: () => null, setItem() {} }));

test.each(["zh", "en"] as const)("%s renders accepted titles as text and keeps old labels", (language) => {
	const previous = useI18nStore.getState().language;
	const node = document.createElement("div");
	document.body.append(node);
	const root = createRoot(node);
	try {
		act(() => {
			useI18nStore.getState().setLanguage(language);
			root.render(
				<SubagentRunCard
					runs={[
						{
							key: "titled",
							agent: "worker",
							title: '<img src="x" onerror="alert(1)">',
							task: "Full private task body",
							status: "running",
						},
						{ key: "legacy", agent: "worker", status: "done" },
					]}
				/>,
			);
		});
		const html = node.innerHTML;
		expect(html).toContain("&lt;img");
		expect(node.querySelector("img")).toBeNull();
		expect(node.querySelector("[onerror]")).toBeNull();
		expect(html).not.toContain("Full private task body");
		expect(html).toContain("Worker 2");
		expect(html).not.toContain('role="tooltip"');
		expect(node.querySelector(`[aria-label="${language === "zh" ? "已完成" : "Done"}"]`)).not.toBeNull();
	} finally {
		act(() => {
			root.unmount();
			useI18nStore.getState().setLanguage(previous);
		});
		node.remove();
	}
});

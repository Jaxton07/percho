// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { useSettingsStore } from "../../stores/settings";
import { SkillsPanel } from "./SkillsPanel";

it("opens the selected skill's full description and path and restores focus on Escape", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const before = useSettingsStore.getState();
	const language = useI18nStore.getState().language;
	const skill = {
		name: "review",
		scope: "project" as const,
		source: "repo",
		path: "/project/.pi/skills/review/SKILL.md",
		description: "Review a change. ".repeat(32).trim(),
		disableModelInvocation: true,
	};
	try {
		useI18nStore.setState({ language: "en" });
		useSettingsStore.setState({
			skills: [
				skill,
				{ ...skill, name: "other", path: "/other/SKILL.md", scope: "user", disableModelInvocation: false },
			],
			skillDiagnostics: [],
		});
		await act(async () => root.render(<SkillsPanel />));
		const cards = host.querySelectorAll<HTMLButtonElement>('li button[aria-haspopup="dialog"]');
		expect(cards).toHaveLength(2);
		expect(cards[0]?.textContent).toContain("Manual only");
		expect(cards[1]?.textContent).not.toContain("Manual only");
		await act(async () => cards[0]?.click());
		const dialog = document.querySelector('[role="dialog"]');
		expect(dialog?.textContent).toContain(skill.description);
		expect(dialog?.textContent).toContain(skill.path);
		expect(dialog?.textContent).not.toContain("/other/");
		await act(async () => {
			document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
		});
		expect(document.querySelector('[role="dialog"]')).toBeNull();
		expect(document.activeElement).toBe(cards[0]);
	} finally {
		await act(async () => root.unmount());
		host.remove();
		useSettingsStore.setState(before);
		useI18nStore.setState({ language });
		vi.unstubAllGlobals();
	}
});

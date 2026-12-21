// @vitest-environment happy-dom
import {
	type EnvironmentRef,
	environmentEntityKey,
	LOCAL_ENVIRONMENT,
	type LoadedResources,
	type LoadedSkill,
	REMOTE_OUTCOME_UNKNOWN,
} from "@percho/shared";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { EnvironmentContext } from "../../environment-context";
import { useI18nStore } from "../../i18n";
import { useRemoteConnectionStore } from "../../stores/remote-connection";
import { useSessionsStore } from "../../stores/sessions";
import { useSettingsStore } from "../../stores/settings";
import { useSlashMenu } from "../composer/use-slash-menu";
import { SkillsPanel } from "./SkillsPanel";

it("saves the Skill's switch without opening details or losing focus", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const before = useSettingsStore.getState();
	const language = useI18nStore.getState().language;
	const previousSession = useSessionsStore.getState().activeSessionId;
	const skill = {
		name: "review",
		scope: "project" as const,
		source: "repo",
		path: "/project/.pi/skills/review/SKILL.md",
		description: "Review a change. ".repeat(32).trim(),
		disableModelInvocation: true,
	};
	const managed = { ...skill, id: "review-id", enabled: true };
	const legacy: LoadedSkill = {
		...skill,
		name: "other",
		path: "/other/SKILL.md",
		scope: "user",
		disableModelInvocation: false,
	};
	const formatter = { ...managed, id: "format-id", name: "format", path: "/format/SKILL.md" };
	const skills = [managed, legacy, formatter];
	const finish = new Map<string, () => void>();
	const setSkillEnabled = vi.fn(
		({ skillId }: { skillId: string }) =>
			new Promise((resolve) => {
				finish.set(skillId, () =>
					resolve({
						skills: skills.map((item) => (item.id === skillId ? { ...item, enabled: false } : item)),
						pending: skillId === "review-id" ? ["session"] : [],
						failed: skillId === "format-id" ? ["session"] : [],
					}),
				);
			}),
	);
	const api = {
		getLoadedResources: async () => ({
			skills,
			skillDiagnostics: [],
			extensions: [],
			extensionErrors: [],
		}),
		setSkillEnabled,
	};
	vi.stubGlobal("pi", { forEnvironment: () => api });
	try {
		useI18nStore.setState({ language: "en" });
		useSessionsStore.setState({ activeSessionId: "session" });
		await act(async () => root.render(<SkillsPanel />));
		const cards = host.querySelectorAll<HTMLButtonElement>('li button[aria-haspopup="dialog"]');
		expect(cards).toHaveLength(3);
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
		const switches = host.querySelectorAll<HTMLButtonElement>('[role="switch"]');
		expect(switches).toHaveLength(2);
		const [toggle, formatToggle] = switches;
		if (!toggle || !formatToggle) throw new Error("Missing Skill switch");
		expect(toggle.getAttribute("aria-label")).toContain("review");
		expect(toggle.getAttribute("aria-checked")).toBe("true");
		toggle.focus();
		await act(async () => {
			toggle.click();
			toggle.click();
		});
		expect(setSkillEnabled).toHaveBeenCalledExactlyOnceWith({
			sessionId: "session",
			skillId: "review-id",
			enabled: false,
		});
		expect(toggle.getAttribute("aria-checked")).toBe("true");
		expect(document.querySelector('[role="dialog"]')).toBeNull();
		await act(async () => formatToggle.click());
		expect(setSkillEnabled).toHaveBeenLastCalledWith({
			sessionId: "session",
			skillId: "format-id",
			enabled: false,
		});
		await act(async () => finish.get("format-id")?.());
		await act(async () => finish.get("review-id")?.());
		expect(host.querySelector('[role="switch"]')).toBe(toggle);
		expect(toggle.getAttribute("aria-checked")).toBe("false");
		expect(formatToggle.getAttribute("aria-checked")).toBe("false");
		expect(document.activeElement).toBe(toggle);
		expect(host.textContent).toContain("when idle");
		await act(async () => useSettingsStore.getState().finishSkillRefresh("session", false));
		expect(host.textContent).not.toContain("when idle");
		expect(host.textContent).toContain("could not apply the change");
	} finally {
		await act(async () => root.unmount());
		host.remove();
		useSettingsStore.setState(before);
		useSessionsStore.setState({ activeSessionId: previousSession });
		useI18nStore.setState({ language });
		vi.unstubAllGlobals();
	}
});

it("isolates same-named skills across two SSH environments and local, and reads back a lost SSH response", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const host = document.createElement("div");
	const root = createRoot(host);
	const previousSession = useSessionsStore.getState().activeSessionId;
	const previousRemote = useRemoteConnectionStore.getState();
	const previousLanguage = useI18nStore.getState().language;
	const before = useSettingsStore.getState();
	const first = { kind: "ssh", connectionId: "first-skill-host", environmentId: "runtime" } as const;
	const second = { kind: "ssh", connectionId: "second-skill-host", environmentId: "runtime" } as const;
	const skill: LoadedSkill = {
		id: "review-id",
		name: "review",
		description: "Review",
		scope: "user",
		source: "user",
		path: "/review/SKILL.md",
		disableModelInvocation: false,
	};
	const fixture = (enabled: boolean) => ({
		getLoadedResources: vi.fn(
			async (): Promise<LoadedResources> => ({
				skills: [{ ...skill, enabled }],
				skillDiagnostics: [],
				extensions: [],
				extensionErrors: [],
			}),
		),
		setSkillEnabled: vi.fn(),
	});
	const localApi = fixture(false);
	const firstApi = fixture(true);
	const secondApi = fixture(false);
	vi.stubGlobal("pi", {
		forEnvironment: (env: EnvironmentRef) =>
			env.kind === "local" ? localApi : env.connectionId === first.connectionId ? firstApi : secondApi,
	});
	const toggle = () => {
		const button = host.querySelector<HTMLButtonElement>('[role="switch"]');
		if (!button) throw new Error("Missing Skill switch");
		return button;
	};
	const checked = () => toggle().getAttribute("aria-checked");
	let revision = 0;
	const connection = (env: Extract<EnvironmentRef, { kind: "ssh" }>, online = true) =>
		useRemoteConnectionStore.setState({
			status: { revision: ++revision, environment: env, state: online ? "connected" : "disconnected" },
			sessionRecovery: null,
		});
	const show = async (env: EnvironmentRef) => {
		await act(async () => {
			if (env.kind === "ssh") connection(env);
			useSessionsStore.setState({ activeSessionId: environmentEntityKey(env, "session") });
			root.render(
				<EnvironmentContext.Provider value={env}>
					<SkillsPanel />
				</EnvironmentContext.Provider>,
			);
		});
	};
	try {
		useI18nStore.setState({ language: "en" });
		await show(LOCAL_ENVIRONMENT);
		expect(checked()).toBe("false");
		await show(first);
		expect(checked()).toBe("true");
		let acknowledge!: () => void;
		firstApi.setSkillEnabled.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					acknowledge = () => {
						const result = {
							skills: [{ ...skill, enabled: false }],
							skillDiagnostics: [],
							extensions: [],
							extensionErrors: [],
						};
						firstApi.getLoadedResources.mockResolvedValue(result);
						resolve({ skills: result.skills, pending: [], failed: [] });
					};
				}),
		);
		await act(async () => toggle().click());
		expect(firstApi.setSkillEnabled).toHaveBeenCalledExactlyOnceWith({
			sessionId: "session",
			skillId: "review-id",
			enabled: false,
		});
		await show(second);
		expect(checked()).toBe("false");
		await act(async () => acknowledge());
		expect(host.textContent).not.toContain("Saved and applied");
		secondApi.setSkillEnabled.mockRejectedValueOnce(new Error("project trust changed"));
		await act(async () => toggle().click());
		expect(checked()).toBe("false");
		expect(host.textContent).toContain("Could not save");
		await show(first);
		expect(checked()).toBe("false");
		let loseReply!: () => void;
		firstApi.setSkillEnabled.mockImplementationOnce(
			() =>
				new Promise((_, reject) => {
					loseReply = () => {
						firstApi.getLoadedResources.mockResolvedValue({
							skills: [{ ...skill, enabled: true }],
							skillDiagnostics: [],
							extensions: [],
							extensionErrors: [],
						});
						reject(new Error(`${REMOTE_OUTCOME_UNKNOWN} Lost the response`));
					};
				}),
		);
		await act(async () => toggle().click());
		await act(async () => {
			connection(first, false);
			loseReply();
		});
		expect(checked()).toBe("false");
		expect(host.textContent).toContain("Could not confirm");
		await act(async () => toggle().click());
		expect(firstApi.setSkillEnabled).toHaveBeenCalledTimes(2);
		await act(async () => connection(first));
		expect(checked()).toBe("true");
		expect(host.textContent).toContain("Checked the saved setting");
		expect(firstApi.setSkillEnabled).toHaveBeenCalledTimes(2);
		await show(LOCAL_ENVIRONMENT);
		expect(checked()).toBe("false");
		expect(localApi.setSkillEnabled).not.toHaveBeenCalled();
		localApi.getLoadedResources.mockResolvedValueOnce({
			skills: [],
			skillDiagnostics: [{ type: "error", message: "Skipped a malformed skill" }],
			extensions: [],
			extensionErrors: [],
		});
		await act(async () => useSessionsStore.setState({ activeSessionId: "different-local-session" }));
		expect(host.textContent).toContain("No manageable skills");
		expect(host.textContent).toContain("Skipped a malformed skill");
		expect(host.querySelector('[role="switch"]')).toBeNull();
		await act(async () => useSessionsStore.setState({ activeSessionId: null }));
		expect(host.textContent).toContain("Open or create a session");
		expect(host.textContent).not.toContain("Skipped a malformed skill");
	} finally {
		await act(async () => root.unmount());
		useSessionsStore.setState({ activeSessionId: previousSession });
		useRemoteConnectionStore.setState(previousRemote);
		useI18nStore.setState({ language: previousLanguage });
		useSettingsStore.setState(before);
		vi.unstubAllGlobals();
	}
});

it("updates session and draft menus on save, ignoring an older command response", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const host = document.createElement("div");
	const root = createRoot(host);
	const previousSession = useSessionsStore.getState().activeSessionId;
	const before = useSettingsStore.getState();
	const skill = {
		id: "review-id",
		name: "review",
		description: "Review",
		scope: "user",
		source: "user",
		path: "/review/SKILL.md",
		enabled: true,
	};
	const candidate = {
		name: "skill:review",
		source: "skill",
		skillId: skill.id,
		description: "Review",
		supported: true,
	};
	let releaseOldDraft!: () => void;
	const listSlashCommandsForCwd = vi.fn().mockImplementationOnce(
		() =>
			new Promise((resolve) => {
				releaseOldDraft = () => resolve([candidate]);
			}),
	);
	const api = {
		getLoadedResources: async () => ({ skills: [skill], skillDiagnostics: [] }),
		listSlashCommands: async () => (skill.enabled ? [candidate] : []),
		listSlashCommandsForCwd: () =>
			listSlashCommandsForCwd() ?? Promise.resolve(skill.enabled ? [candidate] : []),
		setSkillEnabled: async ({ enabled }: { enabled: boolean }) => {
			skill.enabled = enabled;
			return { skills: [{ ...skill }], pending: ["session"], failed: [] };
		},
	};
	vi.stubGlobal("pi", { forEnvironment: () => api });
	function Menu({ sessionId }: { sessionId: string | null }) {
		const menu = useSlashMenu({
			activeSessionId: sessionId,
			cwd: "/project",
			trustVersion: 0,
			text: "/",
			slashCommand: null,
			setText: vi.fn(),
			setSlashCommand: vi.fn(),
			editorRef: { current: null },
			ensureSession: async () => sessionId,
			runSlashCommand: async () => false,
			handleSend: async () => {},
			showFeedback: vi.fn(),
			setError: vi.fn(),
		});
		return <p data-target={sessionId ?? "draft"}>{menu.slashCommands.map((item) => item.name).join(" ")}</p>;
	}
	try {
		useSessionsStore.setState({ activeSessionId: "session" });
		await act(async () =>
			root.render(
				<>
					<SkillsPanel />
					<Menu sessionId="session" />
					<Menu sessionId={null} />
				</>,
			),
		);
		const session = host.querySelector('[data-target="session"]');
		const draft = host.querySelector('[data-target="draft"]');
		const toggle = host.querySelector<HTMLButtonElement>('[role="switch"]');
		if (!session || !draft || !toggle) throw new Error("Missing composer or Skill switch");
		expect(session.textContent).toBe("skill:review");
		await act(async () => toggle.click());
		await act(async () => releaseOldDraft());
		expect(session.textContent).toBe("");
		expect(draft.textContent).toBe("");
		await act(async () => toggle.click());
		expect(session.textContent).toBe("skill:review");
		expect(draft.textContent).toBe("skill:review");
	} finally {
		await act(async () => root.unmount());
		useSessionsStore.setState({ activeSessionId: previousSession });
		useSettingsStore.setState(before);
		vi.unstubAllGlobals();
	}
});

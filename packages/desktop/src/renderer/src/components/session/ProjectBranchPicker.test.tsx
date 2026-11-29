// @vitest-environment happy-dom
import { environmentEntityKey } from "@percho/shared";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { setDailyDirForTest } from "../../lib/daily";
import { useProjectVisibilityStore } from "../../stores/project-visibility";
import { ProjectBranchPicker } from "./ProjectBranchPicker";

const state = vi.hoisted(() => ({
	cwd: "",
	activeSessionId: null,
	setDraftCwd: vi.fn(),
	pickDirectory: vi.fn(),
}));
vi.mock("../../environment-api", () => ({
	getExecutionApi: () => ({ listGitBranches: async () => ({ branches: [], current: null }) }),
}));
vi.mock("../../stores/sessions", () => ({
	useSessionsStore: (select: (s: typeof state) => unknown) => select(state),
}));
vi.mock("../../lib/active-cwd", () => ({ selectActiveCwd: (s: typeof state) => s.cwd }));
vi.mock("../../stores/projects", () => ({
	useProjectsStore: (select: (s: object) => unknown) => select({ allSessions: [], addedProjects: [] }),
	deriveProjects: ({ hiddenProjects }: { hiddenProjects: string[] }) =>
		["/hidden", "/visible"]
			.filter((cwd) => !hiddenProjects.includes(cwd))
			.map((cwd) => ({ cwd, name: cwd.slice(1) })),
}));
vi.mock("../../stores/session-catalog", () => ({
	useSessionCatalogStore: (select: (s: object) => unknown) => select({ byEnvironment: {} }),
}));
vi.mock("../../stores/remote-connection", () => ({
	useRemoteConnectionStore: (select: (s: object) => unknown) =>
		select({ catalog: {}, status: { state: "disconnected" } }),
}));
vi.mock("../../i18n", () => ({ useT: () => (key: string) => key }));
vi.mock("../remote/RemoteEnvironmentIndicator", () => ({
	RemoteEnvironmentIndicator: () => <span data-remote />,
}));
vi.mock("../sidebar/AddProjectDialog", () => ({ AddProjectDialog: () => null }));
vi.mock("../ui/Dropdown", () => ({
	Dropdown: ({ trigger, children }: { trigger: ReactNode; children: (close: () => void) => ReactNode }) => (
		<div>
			{trigger}
			{children(() => {})}
		</div>
	),
}));

it("filters hidden projects from choices without changing an existing draft label", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	state.cwd = "/hidden";
	useProjectVisibilityStore.setState({ hiddenProjects: ["/hidden"] });
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	await act(async () => root.render(<ProjectBranchPicker />));
	expect(host.querySelector("[data-project-picker]")?.textContent).toContain("hidden");
	expect([...host.querySelectorAll("button")].some((b) => b.textContent?.includes("hidden"))).toBe(false);
	expect([...host.querySelectorAll("button")].some((b) => b.textContent?.includes("visible"))).toBe(true);
	await act(() => useProjectVisibilityStore.setState({ hiddenProjects: [] }));
	expect([...host.querySelectorAll("button")].some((b) => b.textContent?.includes("hidden"))).toBe(true);
	await act(() => root.unmount());
	host.remove();
	vi.unstubAllGlobals();
});

it("offers a local daily shortcut from an SSH project", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	state.cwd = environmentEntityKey({ kind: "ssh", connectionId: "a", environmentId: "b" }, "/work/project");
	setDailyDirForTest("/local/daily");
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	await act(() => root.render(<ProjectBranchPicker />));
	const daily = [...host.querySelectorAll("button")].find((button) =>
		button.textContent?.includes("projects.daily"),
	);
	expect(daily).toBeDefined();
	expect(daily?.querySelector("[data-remote]")).toBeNull();
	await act(() => daily?.click());
	expect(state.setDraftCwd).toHaveBeenCalledWith("/local/daily");
	await act(() => root.unmount());
	host.remove();
	setDailyDirForTest(null);
	vi.unstubAllGlobals();
});

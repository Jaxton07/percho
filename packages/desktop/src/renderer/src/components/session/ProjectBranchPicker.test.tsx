// @vitest-environment happy-dom
import { environmentEntityKey } from "@percho/shared";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { setDailyDirForTest } from "../../lib/daily";
import { useProjectVisibilityStore } from "../../stores/project-visibility";
import { ProjectBranchPicker } from "./ProjectBranchPicker";

const remote = { kind: "ssh", connectionId: "a", environmentId: "b" } as const;
const listGitBranches = vi.hoisted(() =>
	vi.fn(async (_args: { cwd: string }) => ({ branches: [], current: null })),
);
const state = vi.hoisted(() => ({
	cwd: "",
	activeSessionId: null,
	remoteOnline: false,
	setDraftCwd: vi.fn(),
	pickDirectory: vi.fn(),
}));
vi.mock("../../environment-api", () => ({
	getExecutionApi: () => ({ listGitBranches }),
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
		select({
			catalog: {},
			status: state.remoteOnline ? { state: "connected", environment: remote } : { state: "disconnected" },
		}),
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

it.each(["/work/project", environmentEntityKey(remote, "/work/project")])(
	"shows a concise branch read error and lets the user retry for %s",
	async (cwd) => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		state.cwd = cwd;
		state.remoteOnline = true;
		listGitBranches.mockClear();
		listGitBranches.mockRejectedValueOnce(new Error("Error invoking remote method: unavailable"));
		const host = document.createElement("div");
		document.body.append(host);
		const root = createRoot(host);
		try {
			await act(async () => root.render(<ProjectBranchPicker />));
			expect(host.textContent).toContain("projects.branchReadFailed");
			expect(host.textContent).not.toContain("Error invoking remote method");
			const retry = [...host.querySelectorAll("button")].find(
				(button) => button.textContent === "projects.refreshGit",
			);
			expect(retry).toBeDefined();
			await act(async () => retry?.click());
			expect(listGitBranches).toHaveBeenCalledTimes(2);
			expect(host.textContent).not.toContain("projects.branchReadFailed");
			expect(host.textContent).toContain("projects.noGit");
		} finally {
			await act(() => root.unmount());
			host.remove();
			state.remoteOnline = false;
			vi.unstubAllGlobals();
		}
	},
);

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
